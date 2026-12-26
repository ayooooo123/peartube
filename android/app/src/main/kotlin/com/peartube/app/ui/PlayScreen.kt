package com.peartube.app.ui

import android.app.Activity
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.IpcByteSource
import com.peartube.shared.isP2PMediaTarget
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Rect
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.WindowManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.VectorConverter
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.ClipOp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import com.peartube.shared.clock
import com.peartube.shared.prettyCodec
import com.peartube.shared.setImmersive
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.lerp
import androidx.compose.ui.unit.min
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.peartube.app.AppModel
import com.peartube.app.BufferingStallTracker
import com.peartube.app.ResumeSeekController
import com.peartube.app.copyableVideoSourceLink
import com.peartube.app.discoverBufferingStallTracker
import com.peartube.app.isBitTorrentStream
import com.peartube.app.Entry
import com.peartube.app.LocalStreamProxy
import com.peartube.app.MiniCorner
import com.peartube.app.ActiveExternalPlayback
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.Room
import com.peartube.app.extractImdbId
import com.peartube.app.SkipPrompt
import com.peartube.app.VideoControlBridge
import com.peartube.app.VideoDisplayMode
import com.peartube.app.VideoMorph
import com.peartube.app.PixelRect
import com.peartube.app.morphDragTravelPx
import com.peartube.app.morphFullChromeAlpha
import com.peartube.app.morphMiniChromeAlpha
import com.peartube.app.shouldCollapseOnRelease
import androidx.compose.runtime.derivedStateOf
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.CompositingStrategy
import com.peartube.app.VideoQueueItem
import com.peartube.app.VideoQueueState
import com.peartube.app.clampMiniPlayerPosition
import com.peartube.app.detectSkipCreditsOrNextPrompt
import com.peartube.app.detectSkipIntroPrompt
import com.peartube.app.fitVideoRectInSlot
import com.peartube.app.miniCornerOffset
import com.peartube.app.normalizePlaybackChapters
import com.peartube.app.plural
import com.peartube.app.isSaved
import com.peartube.app.resolveMiniPlayerSnapCorner
import com.peartube.app.shouldApplyImmersivePolicy
import com.peartube.app.shouldApplyOrientationPolicy
import com.peartube.app.shouldKeepScreenOnForVideo
import com.peartube.app.shouldReportMiniSourceRect
import com.peartube.app.shouldReportPipSourceRect
import com.peartube.app.shouldShowBackgroundAudioBar
import com.peartube.shared.formatBytes
import com.peartube.app.p2pSummary
import com.peartube.app.ChapterSegment
import com.peartube.app.StoryboardFrameSource
import com.peartube.app.chapterSegments
import com.peartube.app.player.Chapter
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.app.player.PlayerState
import com.peartube.app.player.Track
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.delay
import java.util.concurrent.atomic.AtomicBoolean
import java.io.File
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.key

data class MiniCutoutRect(
    val left: Float,
    val top: Float,
    val width: Float,
    val height: Float,
    val cornerRadiusPx: Float,
)

/**
 * Hoisted video playback host that keeps one NativePlayer & PlayerHost surface alive across
 * Fullscreen <-> Floating Mini-Player <-> Android OS Picture-in-Picture <-> Background Audio transitions.
 * Between the full page and the mini player the picture travels ([VideoMorphState]): both pages are
 * composed for the length of the travel and the same surface moves from one's box to the other's.
 */
@Composable
fun VideoSessionHost(
    model: AppModel,
    host: PlayerHost,
    entry: Entry,
    startPositionMs: Long? = null,
    playbackId: Long = 0L,
    mode: VideoDisplayMode = VideoDisplayMode.Fullscreen,
    miniBottomClearance: Dp = 92.dp,
    soundOnlyInBar: Boolean = false,
    onMiniCutoutProviderChanged: ((() -> MiniCutoutRect?)?) -> Unit = {},
    vaultLocked: Boolean = false,
    morph: VideoMorphState = remember { VideoMorphState(mode) },
) {
    val context = LocalContext.current
    val activity = remember(context) { context.activity() }
    val view = LocalView.current
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val activeExternal by model.activeExternalPlayback.collectAsState()
    val captions = rememberExternalCaptions(activeExternal?.discoverCaptions.orEmpty())
    val externalSaveBusy by model.externalSaveBusy.collectAsState()
    val externalPlayBusy by model.externalPlayBusy.collectAsState()
    val videoRecovery by model.videoRecovery.collectAsState()
    val videoQueue by model.videoQueue.collectAsState()
    val liveEntry = remember(entries, entry) {
        if (entry.sourceKind == "external") entry
        else entries.firstOrNull { it.key == entry.key } ?: entries.firstOrNull { it.id == entry.id } ?: entry
    }
    val isBitTorrent = liveEntry.isBitTorrentStream
    var handle by remember { mutableLongStateOf(0L) }
    var openError by remember { mutableStateOf<String?>(null) }
    var state by remember { mutableStateOf(PlayerState()) }
    var lastGoodPositionMs by remember(playbackId, entry.key) { mutableLongStateOf(startPositionMs ?: 0L) }
    // Stop records the position that the player stopped at; closing the screen must not write its older copy over it.
    var stopRecordedProgress by remember { mutableStateOf(false) }
    // Where the seek bar is dragged to, or a seek the player has not reached yet.
    var target by remember { mutableStateOf<Long?>(null) }
    var seekedAt by remember { mutableLongStateOf(0L) }
    var scrubbing by remember { mutableStateOf(false) }
    var controls by remember { mutableStateOf(true) }
    var touches by remember { mutableIntStateOf(0) }
    var panel by remember(mode) { mutableStateOf<VideoPanel?>(null) }
    var queueSheetOpen by remember { mutableStateOf(false) }
    var upNextPrompt by remember(liveEntry.key) { mutableStateOf<VideoQueueItem?>(null) }
    var upNextSecondsLeft by remember(liveEntry.key) { mutableIntStateOf(5) }
    var dismissedSkipKeys by remember(playbackId, liveEntry.key) { mutableStateOf(emptySet<String>()) }
    val isTv = remember(context) {
        (context.resources.configuration.uiMode and Configuration.UI_MODE_TYPE_MASK) == Configuration.UI_MODE_TYPE_TELEVISION ||
            context.packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_LEANBACK)
    }
    var landscapeMode by remember(isTv) { mutableStateOf(isTv) }
    val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val resumePosition = remember(playbackId, entry.key) {
        startPositionMs ?: model.watchHistory.value[entry.key]?.takeIf { it.partial }?.positionMs ?: 0L
    }
    val resumeController = remember(playbackId, entry.key) { ResumeSeekController(resumePosition) }
    val latestState by rememberUpdatedState(state)
    val latestMode by rememberUpdatedState(mode)
    val openingScope = rememberCoroutineScope()

    LaunchedEffect(liveEntry.key, liveEntry.sourceKind) {
        if (liveEntry.sourceKind != "external") {
            runCatching { model.worker.warm(liveEntry.key) }
        }
    }

    DisposableEffect(playbackId, liveEntry.streamUrl, isBitTorrent) {
        model.playStarted = false
        openError = null
        model.setPlayerActive(true)
        host.open(hiddenForBackgroundAudio = latestMode == VideoDisplayMode.BackgroundAudio)
        val soundfont = File(context.filesDir, "soundfont.sf2").takeIf { it.isFile }?.path
        val active = AtomicBoolean(true)
        val opening = openingScope.launch(Dispatchers.IO) {
            var failure: String? = null
            val opened = try {
                val frameRateMode = if (isTv) "exact" else "seamless"
                val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }
                if (bridge != null && isP2PMediaTarget(liveEntry.key, liveEntry.streamUrl, liveEntry.locked, liveEntry.sourceKind)) {
                    NativePlayer.openWithSource(
                        liveEntry.size.takeIf { it > 0L } ?: -1L,
                        null,
                        soundfont,
                        "auto",
                        frameRateMode,
                        false,
                        IpcByteSource(bridge, liveEntry.key),
                    )
                } else {
                    NativePlayer.openWithOptions(
                        LocalStreamProxy.resolvePlayerUrl(liveEntry.streamUrl),
                        soundfont,
                        "auto",
                        frameRateMode,
                        false,
                        isBitTorrent = isBitTorrent,
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                failure = "The player did not start: ${e.message ?: e}"
                0L
            }
            withContext(Dispatchers.Main.immediate + NonCancellable) {
                if (active.get()) {
                    if (opened != 0L && (vaultLocked || latestMode == VideoDisplayMode.BackgroundAudio)) {
                        runCatching { NativePlayer.setBackgroundAudio(opened, true) }
                            .onFailure { Log.w("PearTubePlayer", "initial setBackgroundAudio(true) failed", it) }
                    }
                    openError = failure ?: if (opened == 0L) "The player did not start." else null
                    handle = opened
                } else if (opened != 0L) {
                    NativePlayer.close(opened)
                }
            }
        }
        onDispose {
            active.set(false)
            opening.cancel()
            model.registerVideoControls(null)
            model.updateVideoSourceRect(null)
            model.setPlayerActive(model.musicState.value.playing)
            model.playStarted = false
            model.updateVideoPlaybackState(
                playing = false,
                displayAspect = null,
                positionMs = 0L,
                durationMs = 0L,
                buffering = false,
            )
            if (!stopRecordedProgress) {
                val finalPos = if (resumeController.shouldPreserveResumeProgress) {
                    maxOf(resumePosition, lastGoodPositionMs)
                } else {
                    maxOf(latestState.positionMs, lastGoodPositionMs)
                }
                model.recordWatchProgress(liveEntry, finalPos, latestState.durationMs, forceSync = true)
            }
            onMiniCutoutProviderChanged(null)
            val opened = handle
            handle = 0L
            host.close()
            if (opened != 0L) NativePlayer.close(opened)
        }
    }

    val audioOnly = mode == VideoDisplayMode.BackgroundAudio
    val hostDensity = LocalDensity.current
    val miniCornerRadiusPx = remember(hostDensity) { with(hostDensity) { 18.dp.toPx() } }

    // Both pages are composed while the picture travels between them; at rest only the mode's own page is.
    val reducedMotion = rememberReducedMotion()
    val miniVisible by remember(morph, mode) {
        derivedStateOf { mode == VideoDisplayMode.Mini || (mode == VideoDisplayMode.Fullscreen && morph.fraction(mode) < 1f) }
    }
    val fullVisible by remember(morph, mode) {
        derivedStateOf { mode == VideoDisplayMode.Fullscreen || (mode == VideoDisplayMode.Mini && morph.fraction(mode) > 0f) }
    }
    val miniResting = mode == VideoDisplayMode.Mini && !fullVisible
    val expanded by remember(morph, mode) {
        derivedStateOf { mode == VideoDisplayMode.Fullscreen && morph.fraction(mode) >= 1f }
    }
    DisposableEffect(morph, host) {
        morph.onPlace = { box -> host.place(box.left, box.top, box.width, box.height) }
        onDispose { morph.onPlace = null }
    }
    // The travel plays on the phone's portrait page; TV, landscape and "Remove animations" switch at once.
    LaunchedEffect(morph, mode, morph.dragging, reducedMotion, isTv, landscape) {
        morph.settle(mode, animated = !reducedMotion && !isTv && !landscape)
    }
    // At rest the mini player's own hole shows the picture; in flight the hole follows the picture.
    var miniCutout by remember { mutableStateOf<(() -> MiniCutoutRect?)?>(null) }
    DisposableEffect(morph, miniCornerRadiusPx) {
        onMiniCutoutProviderChanged { morph.cutout(latestMode, miniCornerRadiusPx) ?: miniCutout?.invoke() }
        onDispose { onMiniCutoutProviderChanged(null) }
    }

    // Keep PlayerHost mini-mode chrome and background-audio surface visibility aligned with mode.
    // In flight the surface keeps the mini player's clear backing; the pages' hole gives it its corners.
    LaunchedEffect(host, mode, miniVisible, miniResting, miniCornerRadiusPx) {
        host.setMiniMode(miniVisible, if (miniResting) miniCornerRadiusPx else 0f)
        host.setBackgroundAudioHidden(mode == VideoDisplayMode.BackgroundAudio)
    }

    // Sync foreground/background video surface availability with NativePlayer so locking the screen,
    // vault lock, or explicit background audio drains video packets with zero audio buffering.
    DisposableEffect(handle, vaultLocked, audioOnly) {
        val h = handle
        if (h != 0L) {
            host.setBackgroundAudioListener { bg ->
                if (handle == h) {
                    runCatching { NativePlayer.setBackgroundAudio(h, bg || vaultLocked || audioOnly) }
                        .onFailure { Log.w("PearTubePlayer", "setBackgroundAudio failed", it) }
                }
            }
        } else {
            host.setBackgroundAudioListener(null)
        }
        onDispose { host.setBackgroundAudioListener(null) }
    }

    // Background playback policy: keep playing videos decoding audio seamlessly across screen lock
    // and app switching (MediaPlaybackService keeps AAudio, WakeLock, and P2P/proxy servers alive).
    // Only suspend the native player on ON_STOP when the user had already paused playback.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    // The handle that ON_STOP suspended, until ON_START, Play or Stop takes it back; 0 when none.
    var lifecycleSuspendedHandle by remember { mutableLongStateOf(0L) }
    DisposableEffect(lifecycle, handle) {
        val h = handle
        val observer = LifecycleEventObserver { _, event ->
            if (h == 0L) return@LifecycleEventObserver
            when (event) {
                Lifecycle.Event.ON_STOP -> {
                    val inPip = activity.isInPictureInPictureMode || model.videoMode.value == VideoDisplayMode.Pip
                    if (!inPip && !latestState.playing && !latestState.buffering) {
                        NativePlayer.suspend(h)
                        lifecycleSuspendedHandle = h
                    }
                }
                Lifecycle.Event.ON_START -> {
                    if (lifecycleSuspendedHandle == h) {
                        lifecycleSuspendedHandle = 0L
                        // Still suspended: a Play while the app was away resumes at once and takes the handle back.
                        // resume plays; resumePaused brings the source back with the video paused.
                        // Compose does not recompose while stopped, so this observer still runs for a video that was
                        // closed or replaced meanwhile. That video never plays; resumePaused keeps it usable if it lives.
                        val live = model.activeVideo.value?.playbackId == playbackId
                        val playing = live &&
                            runCatching { PlayerState.parse(NativePlayer.state(h)).playing }.getOrDefault(false)
                        if (playing) NativePlayer.resume(h) else NativePlayer.resumePaused(h)
                    }
                }
                else -> {}
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }

    // Bridge lockscreen / notification / headset / OS PiP RemoteAction controls into NativePlayer.
    DisposableEffect(handle, liveEntry.key) {
        val h = handle
        if (h != 0L) {
            model.registerVideoControls(
                object : VideoControlBridge {
                    override fun play() {
                        if (handle != h) return
                        // Compose does not recompose while the app is stopped, so these controls stay registered for a
                        // video that was replaced meanwhile. Play is not for that video.
                        if (model.activeVideo.value?.playbackId != playbackId) return
                        if (lifecycleSuspendedHandle == h) {
                            // ON_STOP suspended the paused player: resume brings back its source and audio output and
                            // plays, so Play is heard while the app is away. ON_START then has nothing to do.
                            lifecycleSuspendedHandle = 0L
                            runCatching { NativePlayer.resume(h) }
                                .onFailure { Log.w("PearTubePlayer", "resume failed", it) }
                        } else {
                            runCatching { NativePlayer.play(h) }.onFailure { Log.w("PearTubePlayer", "play failed", it) }
                        }
                        val st = runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()
                        if (st != null) {
                            state = st
                            model.updateVideoPlaybackState(
                                playing = st.playing && !st.ended,
                                displayAspect = st.displayAspect,
                                positionMs = st.positionMs,
                                durationMs = st.durationMs,
                                buffering = st.buffering && st.error == null,
                            )
                        }
                    }

                    override fun pause() {
                        if (handle != h) return
                        runCatching { NativePlayer.pause(h) }
                        val st = runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()
                        if (st != null) {
                            state = st
                            model.updateVideoPlaybackState(
                                playing = st.playing && !st.ended,
                                displayAspect = st.displayAspect,
                                positionMs = st.positionMs,
                                durationMs = st.durationMs,
                                buffering = st.buffering && st.error == null,
                            )
                        }
                    }

                    override fun togglePlayPause() {
                        // state, not latestState: these controls also run while the app is stopped, when nothing
                        // recomposes and latestState keeps its old value. play and pause update state at once.
                        if (state.playing) pause() else play()
                    }

                    // These controls also run while the app is stopped, when nothing recomposes and latestState keeps
                    // its old value: read the player. null when this player is not open or does not answer.
                    private fun live(): PlayerState? =
                        if (handle != h) null else runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()

                    private fun current(): PlayerState = live() ?: state

                    override fun seekBy(deltaMs: Long) {
                        val st = current()
                        val curDur = st.durationMs ?: return
                        if (curDur <= 0L) return
                        // From a seek the player has not reached yet, so repeated presses add up.
                        seekTo(((target ?: st.positionMs) + deltaMs).coerceIn(0L, curDur))
                    }

                    override fun seekTo(positionMs: Long) {
                        if (handle != h) return
                        resumeController.notifyUserSeek()
                        val curDur = current().durationMs ?: 0L
                        val clamped = if (curDur > 0L) positionMs.coerceIn(0L, curDur) else positionMs.coerceAtLeast(0L)
                        target = clamped
                        seekedAt = SystemClock.uptimeMillis()
                        runCatching { NativePlayer.seek(h, clamped) }
                    }

                    override fun stop() {
                        val fresh = live()
                        val st = fresh ?: state
                        val finalPos = if (resumeController.shouldPreserveResumeProgress) {
                            maxOf(resumePosition, lastGoodPositionMs)
                        } else {
                            st.positionMs
                        }
                        // A loaded player at 0 after it had played: the user went back to the start, so save the start.
                        // Any other 0 is no position: nothing is saved, and the record on close stays as the fallback.
                        // Loaded means a duration above 0: the player reports an unknown duration as 0.
                        val atStart = finalPos == 0L && lastGoodPositionMs > 0L &&
                            fresh != null && (fresh.durationMs ?: 0L) > 0L && fresh.error == null
                        model.recordWatchProgress(liveEntry, finalPos, st.durationMs, forceSync = true, atStart = atStart)
                        if (finalPos > 0L || atStart) stopRecordedProgress = true
                        // The screen closes its player only at the next recomposition, which waits until the app
                        // returns: suspend the player now so the video stops at once. ON_START then has nothing to do.
                        if (lifecycleSuspendedHandle == h) {
                            lifecycleSuspendedHandle = 0L
                        } else if (handle == h) {
                            runCatching { NativePlayer.suspend(h) }
                                .onFailure { Log.w("PearTubePlayer", "suspend on stop failed", it) }
                        }
                        activity.setImmersive(false, view)
                        model.closeVideo()
                    }

                    override fun enterBackgroundAudio() {
                        if (handle != h) return
                        runCatching { NativePlayer.setBackgroundAudio(h, true) }
                            .onFailure { Log.w("PearTubePlayer", "enterBackgroundAudio failed", it) }
                    }

                    override fun exitBackgroundAudio() {
                        if (handle != h) return
                        // Restore view visibility so SurfaceView recreates and SurfaceCallback.admit()
                        // clears NativePlayer.setBackgroundAudio(h, false) once the new Surface is bound.
                        host.setBackgroundAudioHidden(false)
                    }
                },
            )
        }
        onDispose {
            if (h != 0L) model.registerVideoControls(null)
        }
    }

    // Events come on change; the clock needs a steadier beat, so poll.
    LaunchedEffect(handle) {
        val h = handle
        if (h == 0L) return@LaunchedEffect
        var ticks = 0
        var handledEnded = false
        var waitingSince = SystemClock.uptimeMillis()
        var healthySince = 0L
        var markedHealthy = false
        val startTimeoutMs = if (liveEntry.sourceKind == "external") 35_000L else 90_000L
        val startTimeoutMsg = if (liveEntry.sourceKind == "external") {
            "Upstream stream timed out waiting to start."
        } else {
            "Still waiting for peers to send this video."
        }
        val extSession = model.activeExternalPlayback.value
        val stallTracker = if (extSession?.isDiscoverVideo == true) {
            discoverBufferingStallTracker()
        } else {
            BufferingStallTracker()
        }
        val canAutoMigrateOnStall = playbackId > 0L &&
            liveEntry.sourceKind == "external" &&
            !isBitTorrent &&
            extSession != null &&
            (extSession.isDiscoverVideo || extSession.hasSearchTarget)
        var stallRecoveryTriggered = false
        while (true) {
            val st = PlayerState.parse(NativePlayer.state(h))
            st.displayAspect?.let { host.fit(it) }
            st.videoFps?.let { host.matchFrameRate(it) }
            host.shown(st.positionMs)
            host.dynamicRange(st.videoDynamicRange, st.presentedFrames)
            host.showSubtitles(st.tracks.any { it.kind == "subtitle" && it.stream == st.subtitle })
            state = st
            model.updateVideoPlaybackState(
                playing = st.playing && !st.ended,
                displayAspect = st.displayAspect,
                positionMs = st.positionMs,
                durationMs = st.durationMs,
                buffering = st.buffering && st.error == null,
            )
            val nowMs = SystemClock.uptimeMillis()
            val resumeSeekTarget = resumeController.onSample(
                nowMs = nowMs,
                positionMs = st.positionMs,
                durationMs = st.durationMs,
                buffering = st.buffering,
            )
            if (resumeSeekTarget != null) {
                target = resumeSeekTarget
                seekedAt = nowMs
                stallTracker.notifySeek(nowMs)
                NativePlayer.seek(h, resumeSeekTarget)
            }
            if (st.positionMs > 0 && st.error == null && !resumeController.shouldPreserveResumeProgress) {
                lastGoodPositionMs = st.positionMs
            }
            if (st.positionMs > 0 || st.durationMs != null) waitingSince = nowMs
            val waiting = nowMs - waitingSince
            // Reopening a torrent here would interrupt the native player's longer first-byte wait.
            if (!isBitTorrent && st.positionMs == 0L && st.durationMs == null && st.error == null) {
                if (waiting > startTimeoutMs && openError != startTimeoutMsg) {
                    openError = startTimeoutMsg
                }
            } else if (openError == startTimeoutMsg) {
                openError = null
            }
            if (st.positionMs > 0 && !st.buffering && st.error == null) {
                if (healthySince == 0L) healthySince = nowMs
                if (!markedHealthy && nowMs - healthySince >= 10_000L) {
                    markedHealthy = true
                    model.markVideoPlaybackHealthy(playbackId)
                }
            } else {
                healthySince = 0L
            }
            if (st.positionMs > 0) model.playStarted = true
            if (canAutoMigrateOnStall &&
                !stallRecoveryTriggered &&
                st.error == null &&
                openError == null &&
                !model.videoRecovery.value.active &&
                !model.videoRecovery.value.exhausted
            ) {
                val stallReason = stallTracker.onSample(
                    nowMs = nowMs,
                    buffering = st.buffering,
                    positionMs = st.positionMs,
                    paused = !st.playing && !st.buffering,
                    seeking = scrubbing || target != null || resumeController.shouldPreserveResumeProgress,
                    ended = st.ended,
                )
                if (stallReason != null) {
                    stallRecoveryTriggered = true
                    val resumeAt = maxOf(lastGoodPositionMs, st.positionMs, resumePosition)
                    model.recoverActiveVideo(
                        entry = liveEntry,
                        playbackId = playbackId,
                        errorText = stallReason,
                        resumePositionMs = resumeAt,
                    )
                }
            }
            if ((ticks++ % 16 == 0 || st.ended) && !resumeController.shouldPreserveResumeProgress) {
                model.recordWatchProgress(entry, st.positionMs, st.durationMs, forceSync = st.ended)
            }
            target?.let {
                val timeoutMs = if (st.buffering) 12_000L else 2_500L
                if (!scrubbing && ((!st.buffering && abs(st.positionMs - it) < 1_500) || SystemClock.uptimeMillis() - seekedAt > timeoutMs)) target = null
            }
            if (st.ended) {
                if (!handledEnded) {
                    handledEnded = true
                    val nextQueued = model.videoQueue.value.nextItem
                    if (nextQueued == null) {
                        model.onVideoPlaybackEnded()
                        break
                    }
                    if (latestMode == VideoDisplayMode.Fullscreen) {
                        upNextSecondsLeft = 5
                        upNextPrompt = nextQueued
                        controls = true
                    } else {
                        model.onVideoPlaybackEnded()
                        break
                    }
                }
            } else {
                handledEnded = false
            }
            delay(250)
        }
    }

    LaunchedEffect(upNextPrompt) {
        val prompt = upNextPrompt ?: return@LaunchedEffect
        var sec = 5
        upNextSecondsLeft = sec
        while (sec > 0) {
            delay(1_000L)
            sec -= 1
            upNextSecondsLeft = sec
        }
        if (upNextPrompt == prompt) {
            upNextPrompt = null
            model.recordWatchProgress(liveEntry, latestState.positionMs, latestState.durationMs, forceSync = true)
            model.playNextInVideoQueue()
        }
    }

    LaunchedEffect(controls, state.playing, touches, scrubbing, panel, queueSheetOpen, upNextPrompt, mode) {
        if (mode == VideoDisplayMode.Fullscreen && controls && state.playing && !scrubbing && panel == null && !queueSheetOpen && upNextPrompt == null) {
            delay(3_000)
            controls = false
        }
    }

    val exitOrientation = if (isTv) ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    val keepScreenOn = shouldKeepScreenOnForVideo(mode, vaultLocked)
    DisposableEffect(activity, keepScreenOn) {
        if (keepScreenOn) {
            activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        } else {
            activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
        onDispose {
            activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }
    DisposableEffect(activity, exitOrientation) {
        onDispose {
            if (!activity.isInPictureInPictureMode) {
                activity.requestedOrientation = exitOrientation
                activity.setImmersive(false, view)
            }
        }
    }
    // The system bars stay until the picture has reached the full page, so the page behind does not
    // shift under it; once hidden they stay hidden while a finger holds the picture.
    var barsHidden by remember { mutableStateOf(false) }
    LaunchedEffect(mode, expanded) {
        barsHidden = mode == VideoDisplayMode.Fullscreen && (barsHidden || expanded)
    }
    val immersive = mode == VideoDisplayMode.Fullscreen && (barsHidden || expanded)
    LaunchedEffect(activity, mode, immersive, landscapeMode, isTv, vaultLocked, exitOrientation) {
        val inSystemPip = activity.isInPictureInPictureMode
        if (shouldApplyImmersivePolicy(mode, inSystemPip)) {
            val fullscreen = !vaultLocked && immersive
            activity.setImmersive(fullscreen, view)
        }
        if (shouldApplyOrientationPolicy(mode, inSystemPip, vaultLocked)) {
            if (!vaultLocked && mode == VideoDisplayMode.Fullscreen) {
                activity.requestedOrientation = when {
                    isTv -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
                    landscapeMode -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                }
            } else {
                activity.requestedOrientation = exitOrientation
            }
        }
    }

    val length = state.durationMs ?: 0L
    val shown = target ?: state.positionMs
    val error = openError ?: state.error
    val recovering = videoRecovery.active
    val visibleError = if (recovering) null else error
    val busy = handle != 0L && state.buffering && error == null && !recovering
    val hasFirstFrame = state.videoWidth != null && (!state.buffering || state.positionMs > 0L)
    val normalizedChapters = remember(state.chapters, activeExternal?.discoverChapters, state.durationMs) {
        normalizePlaybackChapters(
            containerChapters = state.chapters,
            discoverChapters = activeExternal?.discoverChapters.orEmpty(),
            durationMs = state.durationMs,
        )
    }
    val chapterSegs = remember(normalizedChapters, state.durationMs) { chapterSegments(normalizedChapters, state.durationMs) }
    val isEpisodePlayback = liveEntry.isEpisode ||
        (activeExternal?.season != null && activeExternal?.episode != null) ||
        activeExternal?.mediaType.equals("series", ignoreCase = true)
    val isDiscoverPlayback = activeExternal?.isDiscoverVideo == true
    val nextQueuedItem = videoQueue.nextItem
    val activeSkipPrompt = remember(
        shown,
        state.durationMs,
        normalizedChapters,
        isEpisodePlayback,
        isDiscoverPlayback,
        nextQueuedItem,
        dismissedSkipKeys,
        upNextPrompt,
        error,
        recovering,
        externalPlayBusy,
        hasFirstFrame,
        scrubbing,
        panel,
        queueSheetOpen,
    ) {
        if (!hasFirstFrame || scrubbing || panel != null || queueSheetOpen || upNextPrompt != null ||
            error != null || recovering || externalPlayBusy
        ) {
            null
        } else {
            val credits = detectSkipCreditsOrNextPrompt(
                positionMs = shown,
                durationMs = state.durationMs,
                chapters = normalizedChapters,
                isEpisode = isEpisodePlayback,
                isExternalVideo = isDiscoverPlayback,
                hasNext = nextQueuedItem != null,
                nextTitle = nextQueuedItem?.title.orEmpty(),
            )?.takeIf { it.key !in dismissedSkipKeys }
            credits ?: detectSkipIntroPrompt(
                positionMs = shown,
                durationMs = state.durationMs,
                chapters = normalizedChapters,
                isEpisode = isEpisodePlayback,
            )?.takeIf { it.key !in dismissedSkipKeys }
        }
    }

    LaunchedEffect(playbackId, error) {
        val errText = error ?: return@LaunchedEffect
        if (playbackId <= 0L) return@LaunchedEffect
        val curRecovery = model.videoRecovery.value
        if (curRecovery.active || curRecovery.exhausted) return@LaunchedEffect
        val resumeAt = maxOf(lastGoodPositionMs, state.positionMs, resumePosition)
        model.recoverActiveVideo(
            entry = liveEntry,
            playbackId = playbackId,
            errorText = errText,
            resumePositionMs = resumeAt,
        )
    }

    fun show() {
        controls = true
        touches++
    }
    fun toggleOrientation() {
        show()
        landscapeMode = !landscapeMode
    }
    fun leave() {
        val finalPos = if (resumeController.shouldPreserveResumeProgress) {
            maxOf(resumePosition, lastGoodPositionMs)
        } else {
            state.positionMs
        }
        model.recordWatchProgress(entry, finalPos, state.durationMs, forceSync = true)
        activity.setImmersive(false, view)
        activity.requestedOrientation = exitOrientation
        model.closeVideo()
    }
    fun minimize() {
        panel = null
        queueSheetOpen = false
        upNextPrompt = null
        landscapeMode = false
        model.minimizeVideo()
    }
    fun advanceToNext() {
        show()
        upNextPrompt = null
        queueSheetOpen = false
        model.recordWatchProgress(liveEntry, state.positionMs, state.durationMs, forceSync = true)
        model.playNextInVideoQueue()
    }
    fun playPause() {
        show()
        if (handle == 0L) return
        if (state.playing) NativePlayer.pause(handle) else NativePlayer.play(handle)
        state = PlayerState.parse(NativePlayer.state(handle))
    }
    fun seekTo(ms: Long) {
        show()
        if (handle == 0L || length <= 0) return
        resumeController.notifyUserSeek()
        val to = ms.coerceIn(0L, length)
        target = to
        seekedAt = SystemClock.uptimeMillis()
        NativePlayer.seek(handle, to)
    }

    // While the vault is locked, keep NativePlayer and lockscreen MediaSession audio alive
    // without rendering video chrome or transparent Surface cutouts behind VaultLockScreen.
    if (vaultLocked) return

    // Mode 0: Audio-only background playback — video surface stays detached while a compact borderless
    // bar lets the user return to video, toggle play/pause, or close cleanly at any time.
    if (mode == VideoDisplayMode.BackgroundAudio) {
        if (shouldShowBackgroundAudioBar(
                hasActiveVideo = true,
                mode = mode,
                inSystemPip = activity.isInPictureInPictureMode,
                vaultLocked = vaultLocked,
                inNavBar = soundOnlyInBar,
            )
        ) {
            BackgroundAudioBar(
                title = liveEntry.title,
                playing = state.playing,
                busy = busy,
                progress = if (length > 0L) (shown.toFloat() / length).coerceIn(0f, 1f) else 0f,
                bottomClearance = miniBottomClearance,
                onExpand = { model.expandVideo() },
                onTogglePlay = ::playPause,
                onClose = ::leave,
            )
        }
        return
    }

    // Mode 1: Android OS Picture-in-Picture — clean full-bleed video only (no chrome or in-app mini-player!)
    if (mode == VideoDisplayMode.Pip) {
        Box(Modifier.fillMaxSize()) {
            Slot(host, Modifier.fillMaxSize(), onBoundsInWindow = null)
            AnimatedVisibility(!hasFirstFrame && error == null, enter = fadeIn(tween(0)), exit = fadeOut(tween(180))) {
                Box(Modifier.fillMaxSize().background(Color.Black))
            }
        }
        return
    }

    // Mode 2: Refined floating draggable Mini-Player with spring corner snap, double-tap enlarge, and background audio.
    // It is also under the full page while the picture travels to or from it.
    if (miniVisible) {
        FloatingVideoMiniPlayer(
            model = model,
            host = host,
            title = liveEntry.title,
            state = state,
            busy = busy,
            hasFirstFrame = hasFirstFrame,
            error = visibleError,
            shown = shown,
            bottomClearance = miniBottomClearance,
            onTogglePlay = ::playPause,
            seekTo = ::seekTo,
            onClose = ::leave,
            onCutoutProviderChanged = { miniCutout = it },
            onSourceRectChanged = { rect ->
                if (shouldReportPipSourceRect(latestMode, activity.isInPictureInPictureMode)) {
                    model.updateVideoSourceRect(rect)
                }
            },
            morph = morph,
            mode = mode,
            resting = miniResting,
        )
    }
    if (!fullVisible) return

    // The phone's video page and landscape cinema share the same player and sheet stack.
    val cinema = landscape || isTv
    fun openPanel(next: VideoPanel) {
        show()
        panel = next
    }
    fun cast() {
        panel = null
        model.recordWatchProgress(liveEntry, state.positionMs, state.durationMs)
        model.openTvsPickerForEntry(liveEntry, state.positionMs)
    }
    fun soundOnly() {
        panel = null
        landscapeMode = false
        model.enterBackgroundAudioMode()
    }
    BackHandler(enabled = mode == VideoDisplayMode.Fullscreen) {
        when {
            queueSheetOpen -> queueSheetOpen = false
            panel != null -> panel = panel?.parent
            upNextPrompt != null -> upNextPrompt = null
            isTv -> leave()
            landscapeMode -> toggleOrientation()
            else -> minimize()
        }
    }

    val audioOptions = remember(state.tracks, state.audio) {
        state.tracks.filter { it.kind == "audio" }.map { it.option(state.audio) }
    }
    val subtitles = remember(state.tracks) { state.tracks.filter { it.kind == "subtitle" } }
    // Subtitles in the stream come first; an external video's caption tracks fill in when it has none.
    val externalCaptions = subtitles.isEmpty() && captions.tracks.isNotEmpty()
    val subtitleOptions = remember(subtitles, state.subtitle, captions.tracks, captions.selected) {
        when {
            subtitles.isNotEmpty() ->
                listOf(Option("Off", -1, subtitles.none { it.stream == state.subtitle })) +
                    subtitles.map { it.option(state.subtitle) }
            externalCaptions -> {
                val selected = captions.selected
                listOf(Option("Off", -1, selected == null)) +
                    captions.tracks.mapIndexed { idx, track -> Option(captionLabel(track), idx, track == selected) }
            }
            else -> emptyList()
        }
    }
    val hasChapters = normalizedChapters.size >= 2 && length > 0L
    val metadata = remember(liveEntry, activeExternal, length) {
        val ext = activeExternal
        listOfNotNull(
            when {
                ext?.isDiscoverVideo == true -> ext.discoverCreatorName.ifBlank { ext.discoverSource }
                liveEntry.isEpisode -> liveEntry.episodeLabel
                ext?.season != null && ext.episode != null -> "S${ext.season}E${ext.episode}"
                else -> "Film"
            }.takeIf { it.isNotBlank() },
            liveEntry.year ?: ext?.year?.toString(),
            length.takeIf { it > 0L }?.let { clock(it) },
        ).joinToString(" · ")
    }
    val selectAudio: (Int) -> Unit = { if (handle != 0L) NativePlayer.selectAudio(handle, it) }
    val selectSubtitle: (Int) -> Unit = if (externalCaptions) {
        { captions.select(captions.tracks.getOrNull(it)) }
    } else {
        { if (handle != 0L) NativePlayer.selectSubtitle(handle, it) }
    }
    val clockText = when {
        state.durationMs != null -> "${clock(shown)} / ${clock(length)}"
        state.buffering || state.positionMs == 0L -> "Loading…"
        else -> clock(state.positionMs)
    }

    val haptics = LocalHapticFeedback.current
    val density = LocalDensity.current
    val collapseFlingPx = remember(density) { with(density) { VideoMorph.FLING_DP_PER_SEC.dp.toPx() } }
    val collapseMinFlingDragPx = remember(density) { with(density) { VideoMorph.MIN_FLING_DRAG_DP.dp.toPx() } }
    val collapseMinTravelPx = remember(density) { with(density) { VideoMorph.MIN_TRAVEL_DP.dp.toPx() } }
    // The travel where the picture does not follow the finger, and until both boxes are known.
    val collapseFallbackTravelPx = remember(density) { with(density) { 250.dp.toPx() } }
    // A drag moves the picture on the phone's portrait page only; elsewhere the release alone decides.
    val latestDragMoves by rememberUpdatedState(!reducedMotion && !cinema)
    var seekToastSide by remember { mutableIntStateOf(0) }
    var seekToastTick by remember { mutableIntStateOf(0) }
    LaunchedEffect(seekToastTick) {
        if (seekToastTick > 0) {
            delay(750L)
            seekToastSide = 0
        }
    }
    val latestShown by rememberUpdatedState(shown)
    val latestScrubbing by rememberUpdatedState(scrubbing)
    val latestPanelOpen by rememberUpdatedState(panel != null)
    val queueActions: @Composable () -> Unit = {
        if (videoQueue.hasNext) {
            VideoChip(SkipNextIcon, "Next", enabled = !externalPlayBusy, onClick = ::advanceToNext)
        }
        if (videoQueue.items.size > 1) {
            VideoChip(
                if (videoQueue.shuffleMode) ShuffleIcon else QueueMusicIcon, "Up Next",
                value = videoQueue.upNextCount.takeIf { it > 0 }?.toString(),
            ) { show(); queueSheetOpen = true }
        }
    }

    val overlay: @Composable () -> Unit = {
        Box(
            Modifier.fillMaxSize()
                // The clock as well, for TalkBack and for android/e2e.mjs: the controls hide.
                .semantics { contentDescription = "Video, $clockText" }
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = {
                            controls = !controls
                            touches++
                        },
                        onDoubleTap = { offset ->
                            val w = size.width.toFloat().coerceAtLeast(1f)
                            when {
                                offset.x < w * 0.35f -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    seekTo(latestShown - 10_000L)
                                    seekToastSide = -1
                                    seekToastTick++
                                }
                                offset.x > w * 0.65f -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    seekTo(latestShown + 10_000L)
                                    seekToastSide = 1
                                    seekToastTick++
                                }
                                else -> {
                                    controls = !controls
                                    touches++
                                }
                            }
                        },
                        onLongPress = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            openPanel(VideoPanel.Details)
                        },
                    )
                }
                .pointerInput(isTv, morph) {
                    // The picture follows the finger down toward the mini player; the release decides where it rests.
                    var dragPx = 0f
                    var fromFraction = 1f
                    var held = false
                    val velocityTracker = VelocityTracker()
                    fun travelPx() = if (latestDragMoves) {
                        morphDragTravelPx(morph.miniBox, morph.fullBox, collapseMinTravelPx, collapseFallbackTravelPx)
                    } else {
                        collapseFallbackTravelPx
                    }
                    fun release(velocityY: Float) {
                        if (!held) return
                        held = false
                        val travel = travelPx()
                        val covered = dragPx + (1f - fromFraction) * travel
                        morph.endDrag(-velocityY / travel)
                        if (shouldCollapseOnRelease(covered, travel, velocityY, collapseFlingPx, collapseMinFlingDragPx)) {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            minimize()
                        }
                    }
                    detectVerticalDragGestures(
                        onDragStart = {
                            dragPx = 0f
                            velocityTracker.resetTracking()
                            held = !isTv && !latestScrubbing && !latestPanelOpen && latestMode == VideoDisplayMode.Fullscreen
                            fromFraction = if (held && latestDragMoves) morph.fraction(latestMode) else 1f
                            if (held && latestDragMoves) morph.beginDrag()
                        },
                        onDragEnd = { release(velocityTracker.calculateVelocity().y) },
                        onDragCancel = {
                            dragPx = 0f
                            fromFraction = 1f
                            release(0f)
                        },
                        onVerticalDrag = { change, dragAmount ->
                            if (held) {
                                velocityTracker.addPosition(change.uptimeMillis, change.position)
                                dragPx = (dragPx + dragAmount).coerceAtLeast(0f)
                                morph.dragTo(fromFraction - dragPx / travelPx())
                            }
                        },
                    )
                },
        ) {
            AnimatedVisibility(
                visible = seekToastSide == -1,
                enter = fadeIn(tween(120)),
                exit = fadeOut(tween(220)),
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(start = 36.dp),
            ) {
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(FloatingDockBg)
                        .border(StrokeHairline, OverVideoEdge, PillShape)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    Text("« 10s", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            AnimatedVisibility(
                visible = seekToastSide == 1,
                enter = fadeIn(tween(120)),
                exit = fadeOut(tween(220)),
                modifier = Modifier
                    .align(Alignment.CenterEnd)
                    .padding(end = 36.dp),
            ) {
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(FloatingDockBg)
                        .border(StrokeHairline, OverVideoEdge, PillShape)
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                ) {
                    Text("10s »", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            if (externalCaptions) {
                ExternalCaptionLine(captions, shown, raised = controls || !state.playing)
            }
            AnimatedVisibility(controls || !state.playing || !hasFirstFrame || panel != null, enter = fadeIn(), exit = fadeOut()) {
                ControlBands(Modifier.fillMaxSize().background(Scrim).windowInsetsPadding(WindowInsets.displayCutout), top = {
                    Row(
                        // The portrait picture is small: no padding under the buttons, and the same sides as the time row.
                        Modifier.fillMaxWidth().padding(horizontal = if (cinema) 20.dp else 12.dp)
                            .padding(top = if (cinema) 14.dp else 8.dp, bottom = if (cinema) 14.dp else 0.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        when {
                            isTv -> OverlayButton(BackIcon, "Back", ::leave)
                            cinema -> OverlayButton(MinimizeIcon, "Leave full screen", ::toggleOrientation)
                            else -> OverlayButton(MinimizeIcon, "Make small. Keeps playing", ::minimize)
                        }
                        if (cinema) {
                            Column(Modifier.weight(1f).padding(horizontal = 8.dp)) {
                                Text(liveEntry.title, color = Ink, fontWeight = FontWeight.Bold, fontSize = 16.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(metadata, color = Ink.copy(alpha = .75f), fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        } else {
                            Spacer(Modifier.weight(1f))
                            if (subtitleOptions.isNotEmpty()) OverlayButton(SubtitlesIcon, "Subtitles", { openPanel(VideoPanel.Subtitles) })
                            if (audioOptions.isNotEmpty()) OverlayButton(AudioIcon, "Audio", { openPanel(VideoPanel.Audio) })
                        }
                        OverlayButton(CastIcon, "Play on a TV", ::cast)
                        OverlayButton(SettingsIcon, "Video settings", { openPanel(VideoPanel.Settings) })
                    }
                }, transport = {
                    if (hasFirstFrame) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(if (cinema) 48.dp else 24.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            OverlayButton(ReplayIcon, "Back 10 seconds", { seekTo(shown - 10_000) }, iconSize = 30.dp, badge = "10")
                            val playSize = if (cinema) 64.dp else 56.dp
                            if (busy) {
                                Spacer(Modifier.size(playSize))
                            } else {
                                OverlayButton(
                                    if (state.playing) PauseIcon else PlayIcon, if (state.playing) "Pause" else "Play", ::playPause,
                                    size = playSize, iconSize = 30.dp, filled = true,
                                )
                            }
                            OverlayButton(ReplayIcon, "Forward 10 seconds", { seekTo(shown + 10_000) }, iconSize = 30.dp, badge = "10", mirrored = true)
                        }
                    }
                }, bottom = {
                    Column(Modifier.fillMaxWidth().padding(horizontal = if (cinema) 22.dp else 12.dp)) {
                        if (cinema) {
                            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (subtitleOptions.isNotEmpty()) {
                                    VideoChip(SubtitlesIcon, "Subtitles", subtitleOptions.firstOrNull { it.selected && it.stream >= 0 }?.label) {
                                        openPanel(VideoPanel.Subtitles)
                                    }
                                }
                                if (audioOptions.isNotEmpty()) VideoChip(AudioIcon, "Audio") { openPanel(VideoPanel.Audio) }
                                if (hasChapters) VideoChip(MenuIcon, "Chapters") { openPanel(VideoPanel.Chapters) }
                                queueActions()
                            }
                        }
                        val timeline: @Composable () -> Unit = {
                            SeekBar(
                                fraction = if (length > 0) shown.toFloat() / length else 0f,
                                enabled = handle != 0L && length > 0,
                                segments = chapterSegs,
                                onScrub = {
                                    scrubbing = true
                                    show()
                                    target = (it.coerceIn(0f, 1f) * length).toLong()
                                },
                                onCommit = {
                                    scrubbing = false
                                    seekTo((it.coerceIn(0f, 1f) * length).toLong())
                                },
                                height = if (cinema) 44.dp else 28.dp,
                            )
                        }
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                if (cinema && length > 0) clock(shown) else clockText,
                                color = Ink, fontSize = 12.sp, maxLines = 1,
                            )
                            if (cinema) {
                                Box(Modifier.weight(1f)) { timeline() }
                                if (length > 0) Text(clock(length), color = Ink, fontSize = 12.sp)
                            } else {
                                // Chapters has the room that the clock and Full screen leave, however large the text is.
                                Box(Modifier.weight(1f)) {
                                    if (hasChapters) VideoChip(null, "Chapters") { openPanel(VideoPanel.Chapters) }
                                }
                            }
                            if (!isTv) {
                                OverlayButton(
                                    if (cinema) FullscreenExitIcon else FullscreenIcon,
                                    if (cinema) "Leave full screen" else "Full screen",
                                    ::toggleOrientation,
                                )
                            }
                        }
                        if (!cinema) timeline()
                    }
                })
            }
            if (busy || (!hasFirstFrame && error == null && !recovering)) {
                val loadingLabel = if (!hasFirstFrame) {
                    val ext = activeExternal
                    val src = ext?.discoverSource.orEmpty().trim()
                    val prov = ext?.provider.orEmpty().trim()
                    when {
                        isBitTorrent -> "Connecting to BitTorrent peers…"
                        src.isNotEmpty() -> {
                            val nice = src.replaceFirstChar { it.uppercaseChar() }
                            val q = ext?.selectedQualityId.orEmpty().trim()
                            if (q.isNotEmpty()) "Buffering $nice ($q)…" else "Buffering $nice stream…"
                        }
                        prov.isNotEmpty() -> {
                            val nice = prov.replaceFirstChar { it.uppercaseChar() }
                            "Connecting to $nice…"
                        }
                        liveEntry.sourceKind != "external" && !liveEntry.local -> "Buffering from PearTube peers…"
                        else -> "Starting playback…"
                    }
                } else {
                    "Buffering…"
                }
                Column(
                    modifier = Modifier.align(Alignment.Center).padding(horizontal = 28.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    CircularProgressIndicator(Modifier.size(44.dp), color = Color.White, strokeWidth = 3.dp)
                    Box(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(OverlayPanelBg)
                            .border(StrokeHairline, OverVideoEdge, PillShape)
                            .padding(horizontal = 14.dp, vertical = 6.dp),
                    ) {
                        Text(
                            text = loadingLabel,
                            color = Ink,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }

    val external = activeExternal
    val saveLabel = when {
        external?.canSaveToPearTube != true -> null
        external.saved -> "Saved"
        externalSaveBusy -> "Saving…"
        !external.isDiscoverVideo && external.homeRelayConfigured && !external.provider.equals("bittorrent", true) -> "Save to Home Relay"
        else -> "Save to PearTube"
    }
    val canSave = !externalSaveBusy && external?.saved == false
    val activePanel = panel
    val skip: @Composable (Modifier) -> Unit = { modifier ->
        AnimatedVisibility(
            visible = activeSkipPrompt != null,
            enter = fadeIn(tween(180)),
            exit = fadeOut(tween(180)),
            modifier = modifier,
        ) {
            activeSkipPrompt?.let { prompt ->
                SkipPromptPill(
                    prompt = prompt,
                    onAction = {
                        dismissedSkipKeys = dismissedSkipKeys + prompt.key
                        if (prompt.actionIsNext) advanceToNext() else prompt.targetMs?.let { seekTo(it) }
                    },
                    onDismiss = { dismissedSkipKeys = dismissedSkipKeys + prompt.key },
                )
            }
        }
    }
    // System PiP starts from the picture on the full page, once the picture rests there.
    fun reportFullSourceRect(box: PixelRect) {
        if (latestMode == VideoDisplayMode.Fullscreen && shouldReportPipSourceRect(latestMode, activity.isInPictureInPictureMode)) {
            val fitted = fitVideoRectInSlot(
                slotLeft = box.left,
                slotTop = box.top,
                slotWidth = box.width,
                slotHeight = box.height,
                aspectRatio = model.videoAspectRatio.value,
            )
            model.updateVideoSourceRect(Rect(fitted.left, fitted.top, fitted.right, fitted.bottom))
        }
    }
    LaunchedEffect(expanded) {
        if (expanded) morph.fullBox?.let(::reportFullSourceRect)
    }
    Box(
        Modifier.fillMaxSize()
            // In flight the page fades over the page behind it and leaves the picture's hole clear.
            .graphicsLayer {
                val fraction = morph.fraction(mode)
                alpha = morphFullChromeAlpha(fraction)
                compositingStrategy = if (fraction < 1f) CompositingStrategy.Offscreen else CompositingStrategy.Auto
            }
            .drawWithContent {
                drawContent()
                morph.cutout(mode, miniCornerRadiusPx)?.let { hole ->
                    drawRoundRect(
                        color = Color.Transparent,
                        topLeft = Offset(hole.left, hole.top),
                        size = Size(hole.width, hole.height),
                        cornerRadius = CornerRadius(hole.cornerRadiusPx, hole.cornerRadiusPx),
                        blendMode = BlendMode.Clear,
                    )
                }
            }
            .then(if (mode == VideoDisplayMode.Fullscreen) Modifier else Modifier.swallowTouches()),
    ) {
        Column(if (activePanel != null) Modifier.clearAndSetSemantics {} else Modifier) {
            // The page hides the status bar, but the camera hole stays: keep the picture below whichever is there.
            val slot = if (cinema) Modifier.fillMaxSize()
            else Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top)).fillMaxWidth().aspectRatio(16f / 9f)
            Box(slot) {
                Slot(host, Modifier.fillMaxSize(), report = morph::reportFull) { bounds ->
                    reportFullSourceRect(PixelRect(bounds.left, bounds.top, bounds.right, bounds.bottom))
                }
                androidx.compose.animation.AnimatedVisibility(!hasFirstFrame && error == null, enter = fadeIn(tween(0)), exit = fadeOut(tween(180))) {
                    Box(Modifier.fillMaxSize().background(Color.Black))
                }
                overlay()
            }
            if (!cinema) {
                VideoPageDetails(
                    model, liveEntry, external, metadata, state, saveLabel, canSave,
                    onList = { minimize(); model.selectRoom(Room.Watch, tab = 1) },
                    onCast = ::cast,
                    onDetails = { openPanel(VideoPanel.Details) },
                    onMinimize = ::minimize,
                    queueActions = queueActions,
                    skip = skip,
                )
            }
        }
        if (externalPlayBusy) {
            Row(
                modifier = Modifier
                    .align(Alignment.Center)
                    .clip(PillShape)
                    .background(OverlayPanelBg)
                    .border(StrokeHairline, OverVideoEdge, PillShape)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                CircularProgressIndicator(
                    color = Pearl,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(18.dp),
                )
                Text("Loading next video…", color = Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        val pendingNext = upNextPrompt
        if (pendingNext != null) {
            UpNextBanner(
                item = pendingNext,
                secondsLeft = upNextSecondsLeft,
                shuffleMode = videoQueue.shuffleMode,
                onPlayNow = ::advanceToNext,
                onCancel = { upNextPrompt = null },
                modifier = Modifier
                    .align(if (landscape) Alignment.BottomEnd else Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .windowInsetsPadding(WindowInsets.displayCutout)
                    .padding(start = 20.dp, end = 20.dp, bottom = 96.dp),
            )
        }
        if (cinema) {
            skip(
                Modifier.align(Alignment.BottomEnd).navigationBarsPadding().windowInsetsPadding(WindowInsets.displayCutout)
                    .padding(start = 20.dp, end = 20.dp, bottom = if (controls || !state.playing) 96.dp else 28.dp),
            )
        }
        if (recovering && videoRecovery.statusText.isNotBlank()) {
            Row(
                modifier = Modifier
                    .align(Alignment.Center)
                    .clip(PillShape)
                    .background(OverlayPanelBg)
                    .border(StrokeHairline, OverVideoEdge, PillShape)
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                CircularProgressIndicator(
                    color = Pearl,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(18.dp),
                )
                Text(videoRecovery.statusText, color = Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        val finalError = visibleError
        if (finalError != null && !externalPlayBusy) {
            Column(
                modifier = Modifier
                    .align(Alignment.Center)
                    .widthIn(max = 380.dp)
                    .padding(24.dp)
                    .cardSurface(RoundedCornerShape(16.dp))
                    .border(StrokeHairline, Danger.copy(alpha = 0.45f), RoundedCornerShape(16.dp))
                    .padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "Playback interrupted",
                    color = Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                Text(
                    text = finalError,
                    color = Danger,
                    fontSize = 12.5.sp,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    HeroPrimaryButton(
                        text = "Retry",
                        icon = PlayIcon,
                        shape = PillShape,
                        onClick = {
                            val resumeAt = maxOf(lastGoodPositionMs, state.positionMs, resumePosition)
                            model.recoverActiveVideo(
                                entry = liveEntry,
                                playbackId = playbackId,
                                errorText = finalError,
                                resumePositionMs = resumeAt,
                                manualRetry = true,
                            )
                        },
                        modifier = Modifier.weight(1f).heightIn(min = 40.dp),
                    )
                    if (activeExternal != null && activeExternal?.discoverUrl.isNullOrBlank()) {
                        HeroGlassButton(
                            text = "Sources",
                            shape = PillShape,
                            onClick = { model.openSourcesForActiveExternal() },
                            modifier = Modifier.heightIn(min = 40.dp),
                        )
                    }
                    HeroGlassButton(
                        text = "Close",
                        shape = PillShape,
                        onClick = ::leave,
                        modifier = Modifier.heightIn(min = 40.dp),
                    )
                }
            }
        }
        if (activePanel != null) {
            val qualities = external?.qualityVariants.orEmpty()
            val formats = remember(entries, liveEntry.id, liveEntry.sourceKind) {
                if (liveEntry.sourceKind == "external") emptyList()
                else entries.filter { it.id == liveEntry.id && !it.locked }.distinctBy { it.key }
            }
            fun closePanel() { panel = null }
            fun save() { closePanel(); model.saveActiveExternalStream() }
            VideoSheet(activePanel, cinema, onBack = { panel = activePanel.parent }, onClose = ::closePanel) {
                when (activePanel) {
                    VideoPanel.Settings -> Column(Modifier.verticalScroll(rememberScrollState())) {
                        if (subtitleOptions.isNotEmpty()) {
                            VideoRow("Subtitles", SubtitlesIcon, subtitleOptions.firstOrNull { it.selected }?.label) { openPanel(VideoPanel.Subtitles) }
                        }
                        if (audioOptions.isNotEmpty()) {
                            VideoRow("Audio", AudioIcon, audioOptions.firstOrNull { it.selected }?.label) { openPanel(VideoPanel.Audio) }
                        }
                        if (qualities.size > 1) {
                            VideoRow("Quality", WatchRoomIcon, qualities.firstOrNull { it.first.id.equals(external?.selectedQualityId, true) }?.first?.displayLabel) {
                                openPanel(VideoPanel.Quality)
                            }
                        }
                        if (formats.size > 1) VideoRow("Version", CopyIcon, formatBytes(liveEntry.size)) { openPanel(VideoPanel.Version) }
                        if (!isTv) VideoRow("Play as sound only", HeadphonesIcon, onClick = ::soundOnly)
                        VideoRow("Play on a TV", CastIcon, onClick = ::cast)
                        if (hasChapters) VideoRow("Chapters", MenuIcon) { openPanel(VideoPanel.Chapters) }
                        if (saveLabel != null) VideoRow(saveLabel, DownloadIcon, enabled = canSave, onClick = ::save)
                        VideoRow("Video details", InfoIcon) { openPanel(VideoPanel.Details) }
                    }
                    VideoPanel.Chapters -> {
                        val watchHistory by model.watchHistory.collectAsState()
                        val frames = remember(external?.discoverStoryboard) { StoryboardFrameSource(external?.discoverStoryboard) }
                        ChapterList(
                            normalizedChapters, shown, state.durationMs,
                            maxOf(watchHistory[liveEntry.key]?.furthestMs ?: 0L, state.positionMs),
                            frames, status?.apiUrl,
                        ) { closePanel(); seekTo(it) }
                    }
                    VideoPanel.Details -> PlayerInfoPanel(
                        model, liveEntry, state, normalizedChapters, ::seekTo,
                        onChapters = { openPanel(VideoPanel.Chapters) },
                        onEpisode = { next ->
                            closePanel()
                            model.recordWatchProgress(liveEntry, state.positionMs, state.durationMs)
                            val queued = videoQueue.items.indexOfFirst { it.entry?.key == next.key }
                            if (queued >= 0) model.jumpVideoQueue(queued) else model.playEntry(next)
                        },
                    )
                    VideoPanel.Subtitles -> TrackPicker(subtitleOptions) { closePanel(); selectSubtitle(it) }
                    VideoPanel.Audio -> TrackPicker(audioOptions, if (isTv) null else ::soundOnly) { closePanel(); selectAudio(it) }
                    VideoPanel.Quality -> {
                        val options = remember(qualities, external?.selectedQualityId) {
                            qualities.mapIndexed { idx, (quality, _) ->
                                val codec = quality.codec.takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
                                Option(quality.displayLabel + codec, idx, quality.id.equals(external?.selectedQualityId, true))
                            }
                        }
                        TrackPicker(options) { idx ->
                            closePanel()
                            val (quality, variant) = qualities[idx]
                            if (!options[idx].selected) model.switchExternalVideoQuality(variant, quality.id, state.positionMs)
                        }
                    }
                    VideoPanel.Version -> {
                        val options = remember(formats, liveEntry.key) {
                            formats.mapIndexed { idx, format ->
                                Option("${formatBytes(format.size)} · ${if (isSaved(format)) "Saved" else "Stream"}", idx, format.key == liveEntry.key)
                            }
                        }
                        TrackPicker(options) { idx ->
                            closePanel()
                            if (!options[idx].selected) {
                                model.recordWatchProgress(liveEntry, state.positionMs, state.durationMs)
                                model.openVideo(formats[idx], state.positionMs)
                            }
                        }
                    }
                }
            }
        }
        if (queueSheetOpen) {
            VideoQueueSheet(
                queue = videoQueue,
                onDismiss = { queueSheetOpen = false },
                onJump = { idx ->
                    queueSheetOpen = false
                    upNextPrompt = null
                    model.recordWatchProgress(liveEntry, state.positionMs, state.durationMs, forceSync = true)
                    model.jumpVideoQueue(idx)
                },
                onRemove = { idx -> model.removeVideoQueueItem(idx) },
                onShuffleUpcoming = { model.shuffleUpcomingVideoQueue() },
                onClearUpcoming = { model.clearUpcomingVideoQueue() },
            )
        }
    }
}

@Composable
private fun SkipPromptPill(
    prompt: SkipPrompt,
    onAction: () -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val isNextAction = prompt.actionIsNext
    val bg = if (isNextAction) Pearl else OverlayPanelBg
    val fg = if (isNextAction) PearlInk else Ink
    val subFg = if (isNextAction) PearlInk.copy(alpha = 0.72f) else Dim
    val borderColor = if (isNextAction) Pearl else Pearl.copy(alpha = 0.55f)
    Row(
        modifier = modifier
            .widthIn(max = 320.dp)
            .shadow(10.dp, PillShape)
            .clip(PillShape)
            .background(bg)
            .border(1.dp, borderColor, PillShape),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(
            modifier = Modifier
                .weight(1f, fill = false)
                .clickable(onClick = onAction)
                .padding(start = 16.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = SkipNextIcon,
                contentDescription = null,
                tint = fg,
                modifier = Modifier.size(18.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(
                    text = prompt.label,
                    color = fg,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (isNextAction && prompt.subtitle.isNotBlank()) {
                    Text(
                        text = prompt.subtitle,
                        color = subFg,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .padding(end = 6.dp)
                .size(30.dp)
                .clip(CircleShape)
                .clickable(onClick = onDismiss)
                .semantics { contentDescription = "Dismiss ${prompt.label}" },
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = CloseIcon,
                contentDescription = null,
                tint = subFg,
                modifier = Modifier.size(15.dp),
            )
        }
    }
}

@Composable
private fun UpNextBanner(
    item: VideoQueueItem,
    secondsLeft: Int,
    shuffleMode: Boolean,
    onPlayNow: () -> Unit,
    onCancel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val eyebrow = if (shuffleMode) {
        "UP NEXT · SHUFFLE · ${secondsLeft}s"
    } else {
        "UP NEXT IN ${secondsLeft}s"
    }
    Column(
        modifier = modifier
            .widthIn(max = 380.dp)
            .fillMaxWidth()
            .shadow(20.dp, PanelShape)
            .clip(PanelShape)
            .background(OverlayPanelBg)
            .border(StrokeHairline, OverVideoEdge, PanelShape)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = eyebrow,
            color = BrandRing,
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 1.sp,
        )
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = "Up next: ${item.title}",
                color = Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            if (item.subtitle.isNotBlank() && !item.title.contains(item.subtitle, ignoreCase = true)) {
                Text(
                    text = item.subtitle,
                    color = Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            HeroPrimaryButton(
                text = "Play Now",
                icon = PlayIcon,
                shape = PillShape,
                onClick = onPlayNow,
                modifier = Modifier.weight(1f).heightIn(min = 42.dp),
            )
            HeroGlassButton(
                text = "Cancel",
                shape = PillShape,
                onClick = onCancel,
                modifier = Modifier.heightIn(min = 42.dp),
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VideoQueueSheet(
    queue: VideoQueueState,
    onDismiss: () -> Unit,
    onJump: (Int) -> Unit,
    onRemove: (Int) -> Unit,
    onShuffleUpcoming: () -> Unit,
    onClearUpcoming: () -> Unit,
) {
    val current = queue.currentItem
    val upcoming = queue.upcomingItems
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = CardBg,
        scrimColor = Bg.copy(alpha = 0.72f),
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = if (queue.shuffleMode) "Shuffle Queue" else "Up Next",
                        color = Ink,
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold,
                    )
                    val summary = listOfNotNull(
                        queue.sourceLabel.takeIf { it.isNotBlank() },
                        if (queue.upNextCount > 0) "${plural(queue.upNextCount, "video", "videos")} remaining" else "End of queue",
                    ).joinToString(" · ")
                    Text(
                        text = summary,
                        color = Dim,
                        fontSize = 12.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                CinemaIcon(CloseIcon, "Close queue", Ink, onClick = onDismiss)
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                QuietActionButton(
                    text = "Shuffle upcoming",
                    icon = ShuffleIcon,
                    active = queue.shuffleMode,
                    enabled = upcoming.size > 1,
                    onClick = onShuffleUpcoming,
                    modifier = Modifier.weight(1f),
                )
                QuietActionButton(
                    text = "Clear",
                    icon = DeleteSweepIcon,
                    enabled = upcoming.isNotEmpty(),
                    onClick = onClearUpcoming,
                )
            }

            if (current != null) {
                Text(
                    text = "NOW PLAYING",
                    color = Dim,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 1.sp,
                )
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(CardShape)
                        .background(Brand.copy(alpha = 0.14f))
                        .border(1.dp, Brand.copy(alpha = 0.50f), CardShape)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .background(Brand),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(PlayIcon, null, tint = BrandOn, modifier = Modifier.size(17.dp))
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = current.title,
                            color = Ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (current.subtitle.isNotBlank()) {
                            Text(
                                text = current.subtitle,
                                color = BrandRing,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }

            HorizontalDivider(thickness = 0.5.dp, color = ListDivider)

            Text(
                text = "UPCOMING",
                color = Dim,
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = 1.sp,
            )

            if (upcoming.isEmpty()) {
                Text(
                    text = "No upcoming videos queued.",
                    color = Dim,
                    fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 12.dp),
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 320.dp),
                    contentPadding = PaddingValues(vertical = 2.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    itemsIndexed(
                        items = upcoming,
                        key = { offset, item -> "${queue.currentIndex + 1 + offset}:${item.queueKey}" },
                    ) { offset, item ->
                        val actualIdx = queue.currentIndex + 1 + offset
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .cardSurface(ControlShape)
                                .clickable { onJump(actualIdx) }
                                .padding(start = 12.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = item.episodeCode ?: "${offset + 1}",
                                color = BrandRing,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                            )
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = item.title,
                                    color = Ink,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val sub = item.subtitle.ifBlank { if (item.isExternal) "External / PearTube" else "Library" }
                                Text(
                                    text = sub,
                                    color = Dim,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            CinemaIcon(
                                icon = CloseIcon,
                                description = "Remove ${item.title}",
                                tint = Dim,
                                onClick = { onRemove(actualIdx) },
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun BackgroundAudioBar(
    title: String,
    playing: Boolean,
    busy: Boolean,
    progress: Float,
    bottomClearance: Dp,
    onExpand: () -> Unit,
    onTogglePlay: () -> Unit,
    onClose: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .navigationBarsPadding(),
    ) {
        Column(
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .padding(start = 14.dp, end = 14.dp, bottom = bottomClearance)
                .shadow(18.dp, CardShape)
                .clip(CardShape)
                .background(CardElevated)
                .semantics { contentDescription = "Background audio: $title. Tap to return to video" }
                .clickable(onClick = onExpand),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(CardBg),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = HeadphonesIcon,
                        contentDescription = null,
                        tint = Brand,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    Text(
                        text = title.ifBlank { "Video" },
                        color = Ink,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = "Background audio",
                        color = Dim,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .semantics { contentDescription = if (playing) "Pause background audio" else "Play background audio" }
                        .clickable(onClick = onTogglePlay),
                    contentAlignment = Alignment.Center,
                ) {
                    if (busy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            color = Ink,
                            strokeWidth = 2.dp,
                        )
                    } else {
                        Icon(
                            imageVector = if (playing) PauseIcon else PlayIcon,
                            contentDescription = null,
                            tint = Ink,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .semantics { contentDescription = "Return to video" }
                        .clickable(onClick = onExpand),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = ExpandMiniIcon,
                        contentDescription = null,
                        tint = Ink,
                        modifier = Modifier.size(18.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .semantics { contentDescription = "Stop background audio" }
                        .clickable(onClick = onClose),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = CloseIcon,
                        contentDescription = null,
                        tint = Dim,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(2.5.dp)
                    .background(GlassHighlight),
            ) {
                val clampedProgress = progress.coerceIn(0f, 1f)
                if (clampedProgress > 0f) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(clampedProgress)
                            .background(Brand),
                    )
                }
            }
        }
    }
}

@Composable
private fun FloatingVideoMiniPlayer(
    model: AppModel,
    host: PlayerHost,
    title: String,
    state: PlayerState,
    busy: Boolean,
    hasFirstFrame: Boolean,
    error: String?,
    shown: Long,
    bottomClearance: Dp,
    onTogglePlay: () -> Unit,
    seekTo: (Long) -> Unit,
    onClose: () -> Unit,
    onCutoutProviderChanged: ((() -> MiniCutoutRect?)?) -> Unit,
    onSourceRectChanged: (Rect?) -> Unit,
    morph: VideoMorphState,
    mode: VideoDisplayMode,
    resting: Boolean,
) {
    val videoAspect by model.videoAspectRatio.collectAsState()
    val length = state.durationMs ?: 0L
    MiniPlayerContent(
        host = host,
        title = title,
        aspectRatio = videoAspect,
        playing = state.playing,
        busy = busy,
        hasFirstFrame = hasFirstFrame,
        error = error,
        progress = if (length > 0L) (shown.toFloat() / length).coerceIn(0f, 1f) else 0f,
        bottomClearance = bottomClearance,
        onExpand = { model.expandVideo() },
        onSendToBackground = { model.enterBackgroundAudioMode() },
        onTogglePlay = onTogglePlay,
        onSeekBack = { seekTo(shown - 10_000L) },
        onSeekForward = { seekTo(shown + 10_000L) },
        onClose = onClose,
        onCutoutProviderChanged = onCutoutProviderChanged,
        onSourceRectChanged = onSourceRectChanged,
        morph = morph,
        mode = mode,
        resting = resting,
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun MiniPlayerContent(
    host: PlayerHost,
    title: String,
    aspectRatio: Float,
    playing: Boolean,
    busy: Boolean,
    hasFirstFrame: Boolean,
    error: String?,
    progress: Float,
    bottomClearance: Dp,
    onExpand: () -> Unit,
    onSendToBackground: () -> Unit,
    onTogglePlay: () -> Unit,
    onSeekBack: () -> Unit,
    onSeekForward: () -> Unit,
    onClose: () -> Unit,
    onCutoutProviderChanged: ((() -> MiniCutoutRect?)?) -> Unit,
    onSourceRectChanged: (Rect?) -> Unit,
    // The travel to and from the full page: off its rest the mini player fades and takes no touches.
    morph: VideoMorphState? = null,
    mode: VideoDisplayMode = VideoDisplayMode.Mini,
    resting: Boolean = true,
) {
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val clampedAspect = aspectRatio.takeIf { it.isFinite() }?.coerceIn(1.35f, 2.0f) ?: (16f / 9f)
    val cornerRadius = 18.dp
    val shape = PanelShape
    val cornerRadiusPx = remember(density) { with(density) { cornerRadius.toPx() } }

    var corner by remember { mutableStateOf(morph?.miniCorner ?: MiniCorner.BottomEnd) }
    val reportBox = remember(morph) { morph?.let { it::reportMini } }
    var initialized by remember { mutableStateOf(false) }
    var dragging by remember { mutableStateOf(false) }
    var showControls by remember { mutableStateOf(true) }
    // Double tap toggles a bigger in-app mini player; only the Expand button goes fullscreen.
    var enlarged by remember { mutableStateOf(false) }
    val toggleSizeOnDoubleTap = {
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        showControls = false
        enlarged = !enlarged
    }
    val enlargeFraction by animateFloatAsState(
        targetValue = if (enlarged) 1f else 0f,
        animationSpec = spring(dampingRatio = Spring.DampingRatioNoBouncy, stiffness = Spring.StiffnessMediumLow),
        label = "miniEnlarge",
    )
    val resizing = enlargeFraction != (if (enlarged) 1f else 0f)
    var touchTick by remember { mutableIntStateOf(0) }
    var containerOriginInRoot by remember { mutableStateOf(Offset.Zero) }
    var containerOriginInWindow by remember { mutableStateOf(Offset.Zero) }
    val posAnim = remember { Animatable(Offset.Zero, Offset.VectorConverter) }
    val elevation by animateDpAsState(
        targetValue = if (dragging) 28.dp else 18.dp,
        animationSpec = tween(140),
        label = "miniElevation",
    )

    LaunchedEffect(showControls, playing, touchTick, dragging) {
        if (showControls && playing && !dragging) {
            delay(3_000L)
            showControls = false
        }
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .onGloballyPositioned { coords ->
                containerOriginInRoot = coords.positionInRoot()
                containerOriginInWindow = coords.positionInWindow()
            }
            .then(if (resting) Modifier else Modifier.swallowTouches()),
    ) {
        val marginX = 14.dp
        val topMargin = 68.dp
        val compactW = (maxWidth * 0.56f).coerceIn(208.dp, 252.dp)
        val enlargedW = (maxWidth * 0.92f).coerceAtMost(maxWidth - marginX * 2)
            .coerceAtMost((maxHeight - topMargin - bottomClearance) * clampedAspect)
            .coerceAtLeast(compactW)
        val miniW = lerp(compactW, enlargedW, enlargeFraction)
        val miniH = miniW / clampedAspect
        val miniWpx = with(density) { miniW.toPx() }
        val miniHpx = with(density) { miniH.toPx() }
        val liveMiniSize by rememberUpdatedState(Size(miniWpx, miniHpx))
        val minX = with(density) { marginX.toPx() }
        val maxX = with(density) { (maxWidth - miniW - marginX).coerceAtLeast(marginX).toPx() }
        val minY = with(density) { topMargin.toPx() }
        val maxY = with(density) { (maxHeight - miniH - bottomClearance).coerceAtLeast(topMargin).toPx() }

        val (targetX, targetY) = miniCornerOffset(corner, minX, maxX, minY, maxY)
        val targetOffset = Offset(targetX, targetY)
        val latestTargetOffset by rememberUpdatedState(targetOffset)

        // Provide live cutout coordinates read directly in App's draw pass so BlendMode.Clear
        // stays locked to the exact same frame as FloatingVideoMiniPlayer and SurfaceView.
        // Size is read from state too, so the cutout follows every frame of the enlarge animation.
        DisposableEffect(onCutoutProviderChanged, cornerRadiusPx) {
            onCutoutProviderChanged {
                val pos = if (initialized) posAnim.value else latestTargetOffset
                val size = liveMiniSize
                MiniCutoutRect(
                    left = containerOriginInRoot.x + pos.x.roundToInt(),
                    top = containerOriginInRoot.y + pos.y.roundToInt(),
                    width = size.width,
                    height = size.height,
                    cornerRadiusPx = cornerRadiusPx,
                )
            }
            onDispose { onCutoutProviderChanged(null) }
        }

        // Only snap/re-clamp when container bounds change (never fight onDragEnd's fling spring).
        LaunchedEffect(minX, maxX, minY, maxY) {
            posAnim.updateBounds(
                lowerBound = Offset(minOf(minX, maxX), minOf(minY, maxY)),
                upperBound = Offset(maxOf(minX, maxX), maxOf(minY, maxY)),
            )
            val (destX, destY) = miniCornerOffset(corner, minX, maxX, minY, maxY)
            val dest = Offset(destX, destY)
            if (!initialized) {
                posAnim.snapTo(dest)
                initialized = true
            } else if (resizing && !dragging) {
                // Bounds move every frame while the size animates: pin the corner so it never clips off-screen.
                posAnim.snapTo(dest)
            } else if (!dragging && !posAnim.isRunning) {
                posAnim.animateTo(
                    targetValue = dest,
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = Spring.StiffnessMediumLow,
                    ),
                )
            }
        }

        // Report PictureInPictureParams sourceRectHint only on settle (never mid-drag or mid-fling).
        LaunchedEffect(initialized, resting, dragging, posAnim.isRunning, resizing, corner, minX, maxX, minY, maxY, containerOriginInWindow) {
            if (initialized && resting && shouldReportMiniSourceRect(VideoDisplayMode.Mini, inSystemPip = false, dragging = dragging, animating = posAnim.isRunning || resizing)) {
                val pos = posAnim.value
                val left = (containerOriginInWindow.x + pos.x).roundToInt()
                val top = (containerOriginInWindow.y + pos.y).roundToInt()
                val w = miniWpx.roundToInt()
                val h = miniHpx.roundToInt()
                if (w > 0 && h > 0) {
                    onSourceRectChanged(Rect(left, top, left + w, top + h))
                }
            }
        }

        Box(
            modifier = Modifier
                .offset {
                    val pos = if (initialized) posAnim.value else targetOffset
                    IntOffset(pos.x.roundToInt(), pos.y.roundToInt())
                }
                .size(miniW, miniH)
                .testTag("videoMiniPlayer")
                .graphicsLayer {
                    alpha = morph?.let { morphMiniChromeAlpha(it.fraction(mode)) } ?: 1f
                    // The shadow lies outside the box: fade each stroke rather than a clipped copy of the box.
                    compositingStrategy = CompositingStrategy.ModulateAlpha
                }
                .outsideShadow(elevation, cornerRadius)
                .clip(shape)
                .pointerInput(Unit) {
                    detectTapGestures(
                        onTap = {
                            showControls = !showControls
                            touchTick++
                        },
                        onDoubleTap = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            showControls = false
                            enlarged = !enlarged
                        },
                    )
                }
                .pointerInput(minX, maxX, minY, maxY) {
                    val velocityTracker = VelocityTracker()
                    detectDragGestures(
                        onDragStart = {
                            dragging = true
                            velocityTracker.resetTracking()
                        },
                        onDragEnd = {
                            dragging = false
                            val end = posAnim.value
                            val vel = velocityTracker.calculateVelocity()
                            val snapped = resolveMiniPlayerSnapCorner(
                                posX = end.x,
                                posY = end.y,
                                velX = vel.x,
                                velY = vel.y,
                                minX = minX,
                                maxX = maxX,
                                minY = minY,
                                maxY = maxY,
                            )
                            if (snapped != corner) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                            corner = snapped
                            morph?.miniCorner = snapped
                            val (destX, destY) = miniCornerOffset(snapped, minX, maxX, minY, maxY)
                            val dest = Offset(destX, destY)
                            val initialVel = Offset(
                                x = vel.x.coerceIn(-4500f, 4500f),
                                y = vel.y.coerceIn(-4500f, 4500f),
                            )
                            scope.launch {
                                posAnim.animateTo(
                                    targetValue = dest,
                                    initialVelocity = initialVel,
                                    animationSpec = spring(
                                        dampingRatio = 0.88f,
                                        stiffness = Spring.StiffnessMediumLow,
                                    ),
                                )
                            }
                        },
                        onDragCancel = {
                            dragging = false
                            val (destX, destY) = miniCornerOffset(corner, minX, maxX, minY, maxY)
                            val dest = Offset(destX, destY)
                            scope.launch {
                                posAnim.animateTo(
                                    targetValue = dest,
                                    animationSpec = spring(
                                        dampingRatio = 0.88f,
                                        stiffness = Spring.StiffnessMediumLow,
                                    ),
                                )
                            }
                        },
                    ) { change, dragAmount ->
                        change.consume()
                        val (nx, ny) = clampMiniPlayerPosition(
                            x = posAnim.value.x + dragAmount.x,
                            y = posAnim.value.y + dragAmount.y,
                            minX = minX,
                            maxX = maxX,
                            minY = minY,
                            maxY = maxY,
                        )
                        val next = Offset(nx, ny)
                        velocityTracker.addPosition(change.uptimeMillis, next)
                        scope.launch(start = CoroutineStart.UNDISPATCHED) { posAnim.snapTo(next) }
                    }
                },
        ) {
            Slot(host, Modifier.fillMaxSize(), report = reportBox, onBoundsInWindow = null)
            if (!hasFirstFrame && error == null) {
                Box(Modifier.fillMaxSize().background(Bg))
            }

            // Tap-to-reveal obsidian glass controls (auto-hides after 3 s while playing for unobstructed video)
            AnimatedVisibility(
                visible = showControls || !playing || busy,
                enter = fadeIn(tween(120)),
                exit = fadeOut(tween(160)),
                modifier = Modifier.fillMaxSize(),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(MiniScrim)
                        .padding(bottom = 2.5.dp),
                ) {
                    // Top bar: truncated title + accessible 44dp touch-target Background Audio, Expand & Close buttons
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 10.dp, end = 2.dp, top = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = title,
                            color = Ink,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 4.dp),
                        )
                        MiniGlassIconButton(
                            icon = HeadphonesIcon,
                            description = "Background audio",
                            onClick = onSendToBackground,
                        )
                        MiniGlassIconButton(
                            icon = ExpandMiniIcon,
                            description = "Expand video",
                            onClick = {
                                touchTick++
                                onExpand()
                            },
                        )
                        MiniGlassIconButton(
                            icon = CloseIcon,
                            description = "Close video",
                            onClick = onClose,
                        )
                    }

                    // Center controls: -10s | 44dp Pearl Play/Pause | +10s
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                        contentAlignment = Alignment.Center,
                    ) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            MiniSeekGlassButton(
                                description = "Back 10 seconds",
                                mirrored = false,
                                onDoubleClick = toggleSizeOnDoubleTap,
                                onClick = {
                                    touchTick++
                                    onSeekBack()
                                },
                            )
                            Box(
                                modifier = Modifier
                                    .size(44.dp)
                                    .shadow(10.dp, CircleShape)
                                    .clip(CircleShape)
                                    .background(Pearl)
                                    .combinedClickable(onDoubleClick = toggleSizeOnDoubleTap) {
                                        touchTick++
                                        onTogglePlay()
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (busy) {
                                    CircularProgressIndicator(
                                        modifier = Modifier.size(20.dp),
                                        color = PearlInk,
                                        strokeWidth = 2.dp,
                                    )
                                } else {
                                    Icon(
                                        imageVector = if (playing) PauseIcon else PlayIcon,
                                        contentDescription = if (playing) "Pause video" else "Play video",
                                        tint = PearlInk,
                                        modifier = Modifier.size(24.dp),
                                    )
                                }
                            }
                            MiniSeekGlassButton(
                                description = "Forward 10 seconds",
                                mirrored = true,
                                onDoubleClick = toggleSizeOnDoubleTap,
                                onClick = {
                                    touchTick++
                                    onSeekForward()
                                },
                            )
                        }
                    }
                }
            }

            // Always-visible subtle 2.5dp playback progress hairline along bottom edge (zero layout shift)
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(2.5.dp)
                    .background(GlassHighlight),
            ) {
                val clampedProgress = progress.coerceIn(0f, 1f)
                if (clampedProgress > 0f) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(clampedProgress)
                            .background(Brand),
                    )
                }
            }
        }
    }
}

/**
 * A drop shadow painted only outside the rounded box. The mini player's box is a hole in the UI over
 * the video SurfaceView, so nothing opaque covers its inside. A layer shadow ([shadow]) also paints
 * its inner fade under the box, and that fade showed over the video as a faint dark border.
 */
private fun Modifier.outsideShadow(elevation: Dp, cornerRadius: Dp): Modifier = drawWithCache {
    val radius = cornerRadius.toPx()
    val blur = elevation.toPx()
    val box = Path().apply { addRoundRect(RoundRect(0f, 0f, size.width, size.height, CornerRadius(radius))) }
    val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
        color = android.graphics.Color.BLACK
        setShadowLayer(blur, 0f, blur / 3f, Color.Black.copy(alpha = 0.45f).toArgb())
    }
    onDrawBehind {
        clipPath(box, ClipOp.Difference) {
            drawIntoCanvas { it.nativeCanvas.drawRoundRect(0f, 0f, size.width, size.height, radius, radius, paint) }
        }
    }
}

@Composable
private fun MiniGlassIconButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(CircleShape)
            .semantics { contentDescription = description }
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(CircleShape)
                .background(MiniButtonBg)
                .border(StrokeHairline, OverVideoEdge, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = Ink, modifier = Modifier.size(16.dp))
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MiniSeekGlassButton(
    description: String,
    mirrored: Boolean,
    onDoubleClick: () -> Unit,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(CircleShape)
            .semantics { contentDescription = description }
            .combinedClickable(onDoubleClick = onDoubleClick, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(CircleShape)
                .background(MiniButtonBg)
                .border(StrokeHairline, OverVideoEdge, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = ReplayIcon,
                contentDescription = null,
                tint = Ink,
                modifier = Modifier
                    .size(22.dp)
                    .graphicsLayer { if (mirrored) scaleX = -1f },
            )
            Text(
                text = "10",
                color = Ink,
                fontSize = 8.sp,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(top = 3.dp),
            )
        }
    }
}

/** Backwards-compatible entry point delegating to [VideoSessionHost]. */
@Composable
fun PlayScreen(model: AppModel, host: PlayerHost, entry: Entry, startPositionMs: Long? = null) {
    VideoSessionHost(
        model = model,
        host = host,
        entry = entry,
        startPositionMs = startPositionMs,
        mode = VideoDisplayMode.Fullscreen,
    )
}


private fun resolutionTier(w: Int?, h: Int?): String? {
    if (w == null || h == null || w <= 0 || h <= 0) return null
    return when {
        w >= 3800 || h >= 2100 -> "4K UHD"
        w >= 2500 || h >= 1400 -> "1440p QHD"
        w >= 1900 || h >= 1000 -> "1080p HD"
        w >= 1200 || h >= 700 -> "720p HD"
        else -> "SD"
    }
}

private fun aspectRatioLabel(w: Int, h: Int): String {
    if (h <= 0) return "—"
    val r = w.toDouble() / h.toDouble()
    return when {
        abs(r - 16.0 / 9.0) < 0.06 -> "16:9"
        abs(r - 4.0 / 3.0) < 0.06 -> "4:3"
        else -> String.format(Locale.ROOT, "%.2f:1", r)
    }
}

@Composable
private fun SpecRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
        Text(label, color = Dim, fontSize = 12.sp)
        Text(value, color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 12.dp))
    }
}

@Composable
private fun PlayerInfoPanel(
    model: AppModel,
    entry: Entry,
    state: PlayerState,
    chapters: List<Chapter>,
    onSeek: (Long) -> Unit,
    onChapters: () -> Unit,
    onEpisode: (Entry) -> Unit,
) {
    val entries by model.entries.collectAsState()
    val status by model.status.collectAsState()
    val activeExternal by model.activeExternalPlayback.collectAsState()
    val watchHistory by model.watchHistory.collectAsState()
    val frameSource = remember(activeExternal?.discoverStoryboard) { StoryboardFrameSource(activeExternal?.discoverStoryboard) }
    val furthestMs = maxOf(watchHistory[entry.key]?.furthestMs ?: 0L, state.positionMs)
    val episodes = remember(entries, entry.id, entry.seriesKey) {
        if (entry.season == null) emptyList()
        else entries.filter { it.season != null && it.seriesKey == entry.seriesKey }
            .distinctBy { it.id }
            .sortedWith(compareBy({ it.season ?: 0 }, { it.episode ?: 0 }))
    }
    val seasons = episodes.mapNotNull { it.seasonLabel }.distinct()
    var season by remember(entry.id) { mutableStateOf(entry.seasonLabel ?: "") }

    val videoTrack = state.tracks.firstOrNull { it.kind == "video" }
    val audioTracks = state.tracks.filter { it.kind == "audio" }
    val subTracks = state.tracks.filter { it.kind == "subtitle" }
    val activeAudio = audioTracks.firstOrNull { it.stream == state.audio }
    val activeSub = subTracks.firstOrNull { it.stream == state.subtitle }

    val resBadge = resolutionTier(state.videoWidth, state.videoHeight)
    val vBadge = videoTrack?.let { prettyCodec(it.codec) }
    val aBadge = activeAudio?.let { prettyCodec(it.codec) }
    val decRaw = state.videoDecoder
    val isHw = decRaw?.lowercase(Locale.ROOT)?.let { "mediacodec" in it || "hardware" in it || "hw" in it } == true

    val depthSuffix = listOfNotNull(
        state.videoBitDepth?.let { "${it}-bit" },
        state.videoChroma,
    ).joinToString(" ").let { if (it.isNotEmpty()) " · $it" else "" }
    val pictureSpec = when {
        state.videoWidth != null && state.videoHeight != null && vBadge != null ->
            "${state.videoWidth} × ${state.videoHeight} (${aspectRatioLabel(state.videoWidth, state.videoHeight)}) · $vBadge$depthSuffix"
        state.videoWidth != null && state.videoHeight != null ->
            "${state.videoWidth} × ${state.videoHeight} (${aspectRatioLabel(state.videoWidth, state.videoHeight)})$depthSuffix"
        vBadge != null -> "$vBadge$depthSuffix"
        else -> "Probing stream…"
    }
    val dynamicSpec = state.videoDynamicRange ?: "SDR"
    val decoderSpec = if (!decRaw.isNullOrBlank()) "$decRaw · ${state.droppedFrames} dropped" else "${state.droppedFrames} dropped frames"
    val bitrateSpec = state.durationMs?.takeIf { it > 1000L && entry.size > 0L }?.let { durMs ->
        val mbps = (entry.size.toDouble() * 8.0) / (durMs.toDouble() / 1000.0) / 1_000_000.0
        String.format(Locale.ROOT, "%.1f Mbps avg · %s", mbps, formatBytes(entry.size))
    } ?: if (entry.size > 0L) formatBytes(entry.size) else null
    val audioSpec = activeAudio?.let { a ->
        val lang = (a.language ?: a.title ?: "Default").uppercase(Locale.ROOT)
        val outTxt = state.audioOutput?.let { " · $it" } ?: ""
        "$lang · ${prettyCodec(a.codec)}$outTxt"
    } ?: (state.audioOutput ?: "None")
    val subSpec = when {
        subTracks.isEmpty() -> "None"
        activeSub != null -> "${(activeSub.language ?: activeSub.title ?: "Active").uppercase(Locale.ROOT)} · ${prettyCodec(activeSub.codec)} (of ${subTracks.size})"
        else -> "Off · ${subTracks.size} available (${subTracks.map { prettyCodec(it.codec) }.distinct().joinToString()})"
    }
    val extLabel = activeExternal?.let { ext ->
        val platform = ext.discoverSource.trim().replaceFirstChar { it.uppercaseChar() }
        val prov = ext.provider.trim().replaceFirstChar { it.uppercaseChar() }
        when {
            platform.isNotEmpty() && ext.discoverCreatorName.isNotBlank() -> "$platform · ${ext.discoverCreatorName}"
            platform.isNotEmpty() -> platform
            prov.equals("Bittorrent", ignoreCase = true) -> "BitTorrent P2P"
            prov.isNotEmpty() -> prov
            else -> "External stream"
        }
    }
    val subtitleLabel = extLabel ?: entry.episodeLabel
    val copyText = rememberCopyText()
    val copyableStreamLink = remember(entry, activeExternal) {
        copyableVideoSourceLink(entry, activeExternal)
    }
    val sourceSpec = when {
        entry.sourceKind == "external" -> {
            val sizePart = if (entry.size > 0L) " · ${formatBytes(entry.size)}" else ""
            val qualPart = activeExternal?.selectedQualityId?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""
            "${extLabel ?: "External stream"}$qualPart$sizePart"
        }
        isSaved(entry) -> "Saved on device · ${formatBytes(entry.size)}"
        entry.cachedBytes > 0 && entry.size > 0 -> "${formatBytes(entry.cachedBytes)} buffered (${((entry.cachedBytes * 100) / entry.size)}%)"
        else -> "Live P2P stream"
    }

    val badges = buildList {
        resBadge?.let { add(it to Brand) }
        state.videoDynamicRange?.takeIf { it != "SDR" }?.let { add(it to Accent) }
        vBadge?.let { add(it to Ink) }
        aBadge?.let { add(it to Ink) }
        decRaw?.takeIf { it.isNotBlank() }?.let { add("${if (isHw) "HW" else "SW"} · $it" to if (isHw) Accent else Dim) }
    }

    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(entry.title, color = Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(subtitleLabel, color = Dim, fontSize = 12.sp)
        }
        if (badges.isNotEmpty()) {
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                badges.forEach { (txt, tint) ->
                    Text(
                        txt,
                        color = tint,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(CardElevated)
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                    )
                }
            }
        }
        Column(
            Modifier
                .fillMaxWidth()
                .cardSurface(RoundedCornerShape(14.dp))
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SpecRow("Video", pictureSpec)
            SpecRow("Dynamic Range", dynamicSpec)
            SpecRow("Decoder", decoderSpec)
            bitrateSpec?.let { SpecRow("Bitrate", it) }
            SpecRow("Audio", audioSpec)
            SpecRow("Subtitles", subSpec)
            SpecRow("Source", sourceSpec)
            copyableStreamLink?.let { link ->
                Row(
                    Modifier.fillMaxWidth().padding(top = 2.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = link,
                        color = Dim,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f).padding(end = 10.dp),
                    )
                    Row(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(CardBg)
                            .clickable {
                                copyText(link)
                                model.notice.value = "Stream link copied"
                            }
                            .padding(horizontal = 10.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(CopyIcon, null, tint = Ink, modifier = Modifier.size(13.dp))
                        Text("Copy link", color = Ink, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
                    }
                }
            }
        }
        PhoneChapterNav(
            chapters = chapters,
            positionMs = state.positionMs,
            durationMs = state.durationMs,
            furthestMs = furthestMs,
            frameSource = frameSource,
            apiUrl = status?.apiUrl,
            onSeek = onSeek,
            onSeeAll = onChapters,
        )
        if (episodes.size > 1) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("EPISODES", color = Dim, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                if (seasons.size > 1) {
                    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        seasons.forEach { s -> FilterChip(selected = season == s, onClick = { season = s }, label = { Text(s) }) }
                    }
                }
                Column(Modifier.heightIn(max = 176.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    episodes.filter { seasons.size <= 1 || it.seasonLabel == season }.forEach { episode ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (episode.id == entry.id) Brand.copy(alpha = .20f) else Color.White.copy(alpha = 0.04f))
                                .clickable { if (episode.id != entry.id) onEpisode(episode) }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(episode.episodeLabel, color = if (episode.id == entry.id) Brand else Ink, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                            Text(formatBytes(episode.size), color = Dim, fontSize = 12.sp, modifier = Modifier.padding(end = 8.dp))
                            if (episode.id == entry.id) Icon(PlayIcon, "Playing", tint = Brand, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }
        }
        p2pSummary(status)?.let { Text(it, color = Brand, fontSize = 11.sp) }
    }
}

// Darker at the edges, where the buttons and the clock are.
private val Scrim = Brush.verticalGradient(
    0f to Color.Black.copy(alpha = 0.6f),
    0.3f to Color.Black.copy(alpha = 0.15f),
    0.6f to Color.Black.copy(alpha = 0.15f),
    1f to Color.Black.copy(alpha = 0.75f),
)

/**
 * Where the native picture goes: PlayerHost keeps its views over this box. A page that shares the
 * picture with another ([VideoMorphState]) reports its box first, and places the picture only when
 * [report] says the picture rests here.
 */
@Composable
private fun Slot(
    host: PlayerHost,
    modifier: Modifier,
    report: ((PixelRect, Offset) -> Boolean)? = null,
    onBoundsInWindow: ((Rect) -> Unit)? = null,
) {
    Box(
        modifier.onGloballyPositioned {
            val b = it.boundsInWindow()
            val left = b.left.roundToInt()
            val top = b.top.roundToInt()
            val width = b.width.roundToInt()
            val height = b.height.roundToInt()
            val rests = report?.invoke(PixelRect(left, top, left + width, top + height), it.positionInWindow() - it.positionInRoot()) ?: true
            if (!rests) return@onGloballyPositioned
            host.place(left, top, width, height)
            if (width > 0 && height > 0) {
                onBoundsInWindow?.invoke(Rect(left, top, left + width, top + height))
            }
        },
    )
}

@Composable
private fun OverlayButton(
    icon: ImageVector,
    description: String,
    onClick: () -> Unit,
    size: Dp = 44.dp,
    iconSize: Dp = 22.dp,
    filled: Boolean = false,
    badge: String? = null,
    mirrored: Boolean = false,
) {
    Box(
        Modifier.size(size).clip(CircleShape)
            .background(if (filled) Pearl else Bg.copy(alpha = .55f))
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, description, tint = if (filled) PearlInk else Color.White, modifier = Modifier.size(iconSize).graphicsLayer { if (mirrored) scaleX = -1f })
        // The replay arrow's circle sits a little below the middle of its box. The number is part of the icon: it
        // keeps its size when the phone's text is larger.
        badge?.let {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale = 1f)) {
                Text(it, color = Color.White, fontSize = 10.sp, fontWeight = FontWeight.Bold, modifier = Modifier.padding(top = 4.dp))
            }
        }
    }
}

/**
 * The rows of controls over the picture: a bar at its top, a bar at its bottom and the transport between them, so
 * no row takes room from another one. The transport sits on the middle of the picture, and moves off it only to stay
 * 16 dp clear of each bar. Where the picture has no room for that, as on a narrow phone in portrait, it sits midway
 * between the bars.
 */
@Composable
private fun ControlBands(
    modifier: Modifier,
    top: @Composable () -> Unit,
    transport: @Composable () -> Unit,
    bottom: @Composable () -> Unit,
) {
    Layout(listOf(top, transport, bottom), modifier) { (topBar, middle, bottomBar), constraints ->
        val loose = constraints.copy(minWidth = 0, minHeight = 0)
        val tops = topBar.map { it.measure(loose) }
        val bottoms = bottomBar.map { it.measure(loose) }
        val middles = middle.map { it.measure(loose) }
        val width = constraints.maxWidth
        val height = constraints.maxHeight
        val gap = 16.dp.roundToPx()
        layout(width, height) {
            val topEdge = tops.maxOfOrNull { it.height } ?: 0
            val bottomEdge = height - (bottoms.maxOfOrNull { it.height } ?: 0)
            tops.forEach { it.place(0, 0) }
            bottoms.forEach { it.place(0, height - it.height) }
            middles.forEach {
                val highest = topEdge + gap
                val lowest = bottomEdge - gap - it.height
                val y = if (highest <= lowest) ((height - it.height) / 2).coerceIn(highest, lowest) else (topEdge + bottomEdge - it.height) / 2
                it.place((width - it.width) / 2, y)
            }
        }
    }
}

/** A thin bar, thicker under the finger: tap or drag to seek. [fraction] is the position. */
@Composable
private fun SeekBar(
    fraction: Float,
    enabled: Boolean,
    segments: List<ChapterSegment>,
    onScrub: (Float) -> Unit,
    onCommit: (Float) -> Unit,
    height: Dp,
) {
    val scrub by rememberUpdatedState(onScrub)
    val commit by rememberUpdatedState(onCommit)
    var active by remember { mutableStateOf(false) }
    var dragFraction by remember { mutableStateOf(0f) }
    Canvas(
        Modifier.fillMaxWidth().height(height)
            .semantics { contentDescription = "Seek" }
            .pointerInput(enabled) {
                if (!enabled) return@pointerInput
                detectTapGestures {
                    val f = (it.x / size.width).coerceIn(0f, 1f)
                    scrub(f)
                    commit(f)
                }
            }
            .pointerInput(enabled) {
                if (!enabled) return@pointerInput
                detectHorizontalDragGestures(
                    onDragStart = {
                        active = true
                        dragFraction = (it.x / size.width).coerceIn(0f, 1f)
                        scrub(dragFraction)
                    },
                    onDragEnd = {
                        active = false
                        commit(dragFraction)
                    },
                    onDragCancel = {
                        active = false
                        commit(dragFraction)
                    },
                ) { change, _ ->
                    change.consume()
                    dragFraction = (change.position.x / size.width).coerceIn(0f, 1f)
                    scrub(dragFraction)
                }
            },
    ) {
        val y = size.height / 2
        val x = size.width * fraction.coerceIn(0f, 1f)
        val stroke = (if (active) 5.dp else 3.dp).toPx()
        if (segments.isEmpty()) {
            drawLine(Color.White.copy(alpha = 0.35f), Offset(0f, y), Offset(size.width, y), stroke, StrokeCap.Round)
            drawLine(Brand, Offset(0f, y), Offset(x, y), stroke, StrokeCap.Round)
        } else {
            // Chapter segments: a small gap at each chapter start, played part in brand.
            val half = 1.5.dp.toPx()
            segments.forEachIndexed { i, seg ->
                val from = seg.from * size.width + if (i > 0) half else 0f
                val to = seg.to * size.width - if (i < segments.lastIndex) half else 0f
                if (to <= from) return@forEachIndexed
                drawLine(Color.White.copy(alpha = 0.35f), Offset(from, y), Offset(to, y), stroke, StrokeCap.Butt)
                val played = minOf(to, x)
                if (played > from) drawLine(Brand, Offset(from, y), Offset(played, y), stroke, StrokeCap.Butt)
            }
        }
        if (enabled) drawCircle(Brand, (if (active) 9.dp else 6.dp).toPx(), Offset(x, y))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VideoPageDetails(
    model: AppModel,
    entry: Entry,
    external: ActiveExternalPlayback?,
    metadata: String,
    state: PlayerState,
    saveLabel: String?,
    canSave: Boolean,
    onList: () -> Unit,
    onCast: () -> Unit,
    onDetails: () -> Unit,
    onMinimize: () -> Unit,
    queueActions: @Composable () -> Unit,
    skip: @Composable (Modifier) -> Unit,
) {
    val context = LocalContext.current
    val link = remember(entry, external) {
        if (entry.isPrivate || entry.locked) null
        else external?.discoverUrl?.takeIf { it.isNotBlank() } ?: entry.magnetUrl.takeIf { it.isNotBlank() }
    }
    val specs = remember(state.videoWidth, state.videoHeight, state.videoDynamicRange, state.tracks, entry.size) {
        listOfNotNull(
            resolutionTier(state.videoWidth, state.videoHeight),
            state.videoDynamicRange,
            state.tracks.firstOrNull { it.kind == "video" }?.codec?.let(::prettyCodec),
            entry.size.takeIf { it > 0L }?.let(::formatBytes),
        ).joinToString(" · ")
    }
    val imdb = remember(entry.id, external?.imdbId) { extractImdbId(external?.imdbId) ?: extractImdbId(entry.id) }
    val similar by produceState(emptyList<CatalogBrowseItem>(), imdb) {
        if (imdb != null && !entry.isPrivate && external?.isDiscoverVideo != true) {
            value = model.loadSimilarTitles(
                imdb, if (entry.isEpisode || external?.mediaType == "series") "series" else "movie",
                entry.title, emptyList(), entry.year?.toIntOrNull() ?: external?.year,
            )
        }
    }
    Column(
        Modifier.fillMaxSize().background(Bg).navigationBarsPadding().verticalScroll(rememberScrollState())
            .padding(top = 16.dp, bottom = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        // The title and its line read as one block, apart from the actions.
        Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(entry.title, color = Ink, fontWeight = FontWeight.Bold, fontSize = 19.sp, lineHeight = 24.sp)
            if (metadata.isNotBlank()) Text(metadata, color = Dim, fontSize = 13.sp)
        }
        // Wrap, so no action hides past the screen edge.
        FlowRow(
            Modifier.padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (entry.sourceKind != "external") {
                QuietActionButton("My list", onList, icon = CheckIcon)
                if (!isSaved(entry)) {
                    QuietActionButton(
                        if (entry.pinned) "Downloading…" else "Download", { model.pinEntry(entry) },
                        icon = DownloadIcon, enabled = !entry.pinned,
                    )
                }
            }
            if (saveLabel != null) {
                QuietActionButton(saveLabel, { model.saveActiveExternalStream() }, icon = DownloadIcon, enabled = canSave)
            }
            QuietActionButton("Cast", onCast, icon = CastIcon)
            if (link != null) {
                QuietActionButton("Share", {
                    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link)
                    context.startActivity(Intent.createChooser(send, null))
                }, icon = ShareIcon)
            }
            queueActions()
        }
        Row(
            Modifier.padding(horizontal = 16.dp).fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(CardBg)
                .semantics { contentDescription = "Content info" }.clickable(onClick = onDetails)
                .heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (entry.isSwarmVideo()) ripenessOf(entry)?.let { RipenessLabel(it) }
            Text(specs.ifBlank { "Video details" }, color = Ink, fontSize = 13.sp, modifier = Modifier.weight(1f))
            Icon(InfoIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
        }
        skip(Modifier.padding(horizontal = 16.dp))
        if (similar.isNotEmpty()) {
            SimilarTitlesShelf(similar, loading = false, onOpenItem = {
                onMinimize()
                model.openCinemaDetail(it.toCinemaDiscoverItem())
            })
        }
    }
}

@Composable
private fun VideoChip(
    icon: ImageVector?,
    label: String,
    value: String? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        Modifier.clip(PillShape).background(Bg.copy(alpha = .55f))
            .border(StrokeHairline, OverVideoEdge, PillShape).clickable(enabled = enabled, onClick = onClick)
            .heightIn(min = 44.dp).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        if (icon != null) Icon(icon, null, tint = Ink, modifier = Modifier.size(17.dp))
        Text(label, color = Ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (value != null) Text(value, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 160.dp))
    }
}

private enum class VideoPanel(val title: String, val parent: VideoPanel? = null) {
    Settings("Video settings"),
    Subtitles("Subtitles", Settings),
    Audio("Audio", Settings),
    Quality("Quality", Settings),
    Version("Version", Settings),
    Chapters("Chapters"),
    Details("Video details"),
}

@Composable
private fun VideoSheet(
    panel: VideoPanel,
    cinema: Boolean,
    onBack: () -> Unit,
    onClose: () -> Unit,
    content: @Composable () -> Unit,
) {
    Box(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().background(Bg.copy(alpha = .55f)).pointerInput(Unit) { detectTapGestures { onClose() } })
        val sheet = Modifier.align(if (cinema) Alignment.CenterEnd else Alignment.BottomCenter)
            .windowInsetsPadding(WindowInsets.displayCutout).navigationBarsPadding().padding(10.dp)
        Surface(
            modifier = (if (cinema) sheet.fillMaxHeight().width(372.dp) else sheet.fillMaxWidth())
                .semantics { paneTitle = panel.title },
            shape = RoundedCornerShape(if (cinema) 22.dp else 26.dp),
            color = CardElevated,
            shadowElevation = 14.dp,
        ) {
            Column(Modifier.padding(horizontal = if (cinema) 14.dp else 18.dp, vertical = 10.dp)) {
                Column(
                    Modifier.fillMaxWidth().pointerInput(cinema) {
                        var distance = 0f
                        detectDragGestures(
                            onDragStart = { distance = 0f },
                            onDragEnd = { if (distance > 48.dp.toPx()) onClose() },
                        ) { _, drag -> distance += if (cinema) drag.x else drag.y }
                    },
                ) {
                    if (!cinema) {
                        Box(
                            Modifier.align(Alignment.CenterHorizontally).padding(bottom = 6.dp)
                                .size(40.dp, 5.dp).clip(PillShape).background(Line),
                        )
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        if (panel.parent != null) CinemaIcon(BackIcon, "Back to video settings", Ink, onBack)
                        Text(panel.title, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                        CinemaIcon(CloseIcon, "Close", Ink, onClose)
                    }
                }
                key(panel) { content() }
            }
        }
    }
}

@Composable
private fun VideoRow(
    label: String,
    icon: ImageVector? = null,
    value: String? = null,
    checked: Boolean? = null,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
            .semantics { if (checked != null) selected = checked }
            .clickable(enabled = enabled, onClick = onClick).heightIn(min = 48.dp).padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (icon != null) Icon(icon, null, tint = Dim, modifier = Modifier.size(20.dp))
        Text(
            label, color = if (!enabled) Dim else if (checked == true) Brand else Ink,
            fontWeight = FontWeight.Medium, fontSize = 15.sp, modifier = Modifier.weight(1f),
        )
        if (!value.isNullOrBlank()) Text(value, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 150.dp))
        if (checked == true) Icon(CheckIcon, null, tint = Brand, modifier = Modifier.size(20.dp))
    }
}

private data class Option(val label: String, val stream: Int, val selected: Boolean)

private fun Track.option(active: Int?): Option {
    val lang = language?.takeIf { it.isNotBlank() && it != "und" }?.let {
        Locale.forLanguageTag(it).displayLanguage.ifBlank { it }
    }
    val name = title?.takeIf { it.isNotBlank() }
    val label = listOfNotNull(name, lang?.takeUnless { it.equals(name, true) }).joinToString(" · ").ifBlank { "Track $stream" }
    return Option(if (codec.isBlank()) label else "$label · ${prettyCodec(codec)}", stream, stream == active)
}

@Composable
private fun TrackPicker(options: List<Option>, onSoundOnly: (() -> Unit)? = null, onSelect: (Int) -> Unit) {
    LazyColumn(Modifier.fillMaxWidth()) {
        itemsIndexed(options) { _, option ->
            VideoRow(option.label, checked = option.selected) { onSelect(option.stream) }
        }
        if (onSoundOnly != null) item { VideoRow("Play as sound only", HeadphonesIcon, onClick = onSoundOnly) }
    }
}

internal tailrec fun Context.activity(): Activity = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.activity()
    else -> error("The play screen needs an activity")
}
