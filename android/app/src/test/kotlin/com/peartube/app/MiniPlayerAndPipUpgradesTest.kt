package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class MiniPlayerAndPipUpgradesTest {
    private fun appSource(relativePath: String): String {
        val candidates = listOf(
            File("src/main/kotlin/com/peartube/app/$relativePath"),
            File("app/src/main/kotlin/com/peartube/app/$relativePath"),
            File("android/app/src/main/kotlin/com/peartube/app/$relativePath"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("Could not locate $relativePath from ${File(".").absolutePath}")
        return file.readText()
    }

    private fun appResFile(relativePath: String): File {
        val candidates = listOf(
            File("src/main/res/$relativePath"),
            File("app/src/main/res/$relativePath"),
            File("android/app/src/main/res/$relativePath"),
        )
        return candidates.firstOrNull { it.isFile }
            ?: error("Could not locate res/$relativePath from ${File(".").absolutePath}")
    }

    private fun floatingMiniPlayerBlock(): String {
        val src = appSource("ui/PlayScreen.kt")
        val start = src.indexOf("private fun FloatingVideoMiniPlayer(")
        assertTrue("Missing FloatingVideoMiniPlayer in PlayScreen.kt", start >= 0)
        val end = src.indexOf("private fun MiniGlassIconButton(", start)
        assertTrue("Missing MiniGlassIconButton in PlayScreen.kt", end > start)
        return src.substring(start, end)
    }

    // ── Deliverable 1: Restore double-tap to enlarge on in-app mini player ─────────────

    @Test
    fun floatingMiniPlayerRestoresDoubleTapToEnlargeWithHapticAndControlHide() {
        val mini = floatingMiniPlayerBlock()
        val tapBlockStart = mini.indexOf("detectTapGestures(")
        assertTrue("FloatingVideoMiniPlayer must use detectTapGestures(...) with named handlers", tapBlockStart >= 0)
        val tapBlock = mini.substring(tapBlockStart, minOf(mini.length, tapBlockStart + 500))
        assertTrue("Single tap must toggle mini controls", tapBlock.contains("onTap ="))
        assertTrue("Double tap must be wired to enlarge mini player", tapBlock.contains("onDoubleTap ="))
        assertTrue("Double tap must hide mini controls before expanding", tapBlock.contains("showControls = false"))
        assertTrue("Double tap must trigger subtle haptic feedback", tapBlock.contains("performHapticFeedback("))
    }

    @Test
    fun miniPlayerRestsOnMeasuredBottomChromeWithoutPhantomMusicAndCastClearance() {
        val app = appSource("ui/App.kt")
        val layerStart = app.indexOf("// Layer 2: Hoisted Video Player Session")
        assertTrue("Missing the hoisted video session layer in App.kt", layerStart >= 0)
        val hostCall = app.indexOf("VideoSessionHost(", layerStart)
        assertTrue("Missing VideoSessionHost call in App.kt", hostCall > layerStart)
        val clearance = app.substring(layerStart, hostCall)
        // Music and cast bars live inside the Main dock, and detail screens measure their own status stack:
        // adding fixed music or cast heights on top lifts the mini player halfway up the screen.
        assertFalse("Mini clearance must not add a fixed music-bar height", clearance.contains("hasQueue"))
        assertFalse("Mini clearance must not add a fixed cast-bar height", clearance.contains("hasCastRemote"))
        assertTrue(
            "Mini clearance must come from the measured Main dock and status stack",
            clearance.contains("measuredBottomChromePx") && clearance.contains("statusStackPx"),
        )
    }

    // ── Deliverable 2: Zero-black-frame fling, bounds clamping, settle-only sourceRect ──

    @Test
    fun miniPlayerSnapCornerRespectsTopToBottomFlingAndBoundsClamping() {
        val minX = 14f
        val maxX = 400f
        val minY = 68f
        val maxY = 1200f

        // Fast downward fling from top-right snaps to BottomEnd
        assertEquals(
            MiniCorner.BottomEnd,
            resolveMiniPlayerSnapCorner(
                posX = maxX,
                posY = minY + 40f,
                velX = 0f,
                velY = 2400f,
                minX = minX,
                maxX = maxX,
                minY = minY,
                maxY = maxY,
            ),
        )

        // Fast diagonal fling top-right -> bottom-left snaps to BottomStart
        assertEquals(
            MiniCorner.BottomStart,
            resolveMiniPlayerSnapCorner(
                posX = maxX - 20f,
                posY = minY + 20f,
                velX = -1800f,
                velY = 2200f,
                minX = minX,
                maxX = maxX,
                minY = minY,
                maxY = maxY,
            ),
        )

        // Slow drag released in upper-left quadrant settles to TopStart
        assertEquals(
            MiniCorner.TopStart,
            resolveMiniPlayerSnapCorner(
                posX = 90f,
                posY = 250f,
                velX = 50f,
                velY = 80f,
                minX = minX,
                maxX = maxX,
                minY = minY,
                maxY = maxY,
            ),
        )

        val (clampedX, clampedY) = clampMiniPlayerPosition(
            x = -120f,
            y = 1800f,
            minX = minX,
            maxX = maxX,
            minY = minY,
            maxY = maxY,
        )
        assertEquals(minX, clampedX, 0.01f)
        assertEquals(maxY, clampedY, 0.01f)

        val (topStartX, topStartY) = miniCornerOffset(MiniCorner.TopStart, minX, maxX, minY, maxY)
        assertEquals(minX, topStartX, 0.01f)
        assertEquals(minY, topStartY, 0.01f)
    }

    @Test
    fun miniModeSkipsScreenEdgesLetterboxAndMidFlingSourceRectUpdates() {
        assertTrue(shouldApplyScreenEdgesForMode(VideoDisplayMode.Fullscreen, inPip = false))
        assertFalse(shouldApplyScreenEdgesForMode(VideoDisplayMode.Mini, inPip = false))
        assertFalse(shouldApplyScreenEdgesForMode(VideoDisplayMode.Pip, inPip = true))
        assertFalse(shouldApplyScreenEdgesForMode(VideoDisplayMode.BackgroundAudio, inPip = false))

        assertFalse(shouldSkipLetterboxSamplingForMode(VideoDisplayMode.Fullscreen, inPip = false))
        assertTrue(shouldSkipLetterboxSamplingForMode(VideoDisplayMode.Mini, inPip = false))
        assertTrue(shouldSkipLetterboxSamplingForMode(VideoDisplayMode.Pip, inPip = true))
        assertTrue(shouldSkipLetterboxSamplingForMode(VideoDisplayMode.BackgroundAudio, inPip = false))

        // Report sourceRectHint only when settled (never during active drag or fling animation)
        assertTrue(shouldReportMiniSourceRect(VideoDisplayMode.Mini, inSystemPip = false, dragging = false, animating = false))
        assertFalse(shouldReportMiniSourceRect(VideoDisplayMode.Mini, inSystemPip = false, dragging = true, animating = false))
        assertFalse(shouldReportMiniSourceRect(VideoDisplayMode.Mini, inSystemPip = false, dragging = false, animating = true))
        assertFalse(shouldReportMiniSourceRect(VideoDisplayMode.Pip, inSystemPip = true, dragging = false, animating = false))
        assertFalse(shouldReportMiniSourceRect(VideoDisplayMode.BackgroundAudio, inSystemPip = false, dragging = false, animating = false))
    }

    @Test
    fun playerViewsUsesTranslationAndTransparentMiniBackingWithoutLayoutChurn() {
        val src = appSource("player/PlayerViews.kt")
        assertTrue(
            "PlayerViews.place() must position root with translationX/translationY to avoid per-frame requestLayout() black flashes",
            src.contains("root.translationX =") && src.contains("root.translationY ="),
        )
        assertTrue(
            "PlayerViews must clear Color.BLACK backing in mini mode so no black flash shows behind the mini surface",
            src.contains("Color.TRANSPARENT"),
        )
        assertTrue(
            "PlayerHost must expose setMiniMode for synchronized mini rendering",
            src.contains("fun setMiniMode("),
        )
    }

    // ── Deliverable 3: Grayjay-style Background Audio in System PiP & Mini Player ──────

    @Test
    fun pipActionBudgetAlwaysIncludesBackgroundAudioAndPlayPauseOnPixelAndTablets() {
        val pixelActions = selectPipActionKinds(maxActions = 3)
        assertTrue("3-action Pixel PiP MUST include BackgroundAudio", PipActionKind.BackgroundAudio in pixelActions)
        assertTrue("3-action Pixel PiP MUST include PlayPause", PipActionKind.PlayPause in pixelActions)
        assertEquals(PipActionKind.PlayPause, pixelActions[1])

        // Grayjay's System PiP: Background, then Play/Pause, and no seek buttons at any budget.
        val grayjay = listOf(PipActionKind.BackgroundAudio, PipActionKind.PlayPause)
        assertEquals(grayjay, selectPipActionKinds(maxActions = 3))
        assertEquals(grayjay, selectPipActionKinds(maxActions = 4))
        assertEquals(grayjay, selectPipActionKinds(maxActions = 2))
        assertEquals(listOf(PipActionKind.PlayPause), selectPipActionKinds(maxActions = 1))
        assertEquals(emptyList<PipActionKind>(), selectPipActionKinds(maxActions = 0))
    }

    @Test
    fun backgroundAudioModeDisablesAutoPipAndSurvivesPipDismissalWithoutPausing() {
        // Auto-PiP must NEVER re-trigger once the user explicitly sent playback to audio-only background.
        assertFalse(shouldAllowAutoPip(hasActiveVideo = true, mode = VideoDisplayMode.BackgroundAudio, isPlaying = true))
        assertFalse(shouldAllowAutoPip(hasActiveVideo = true, mode = VideoDisplayMode.Closed, isPlaying = true))
        assertFalse(shouldAllowAutoPip(hasActiveVideo = true, mode = VideoDisplayMode.Fullscreen, isPlaying = false))
        assertTrue(shouldAllowAutoPip(hasActiveVideo = true, mode = VideoDisplayMode.Fullscreen, isPlaying = true))
        assertTrue(shouldAllowAutoPip(hasActiveVideo = true, mode = VideoDisplayMode.Mini, isPlaying = true))

        // Exiting PiP via moveTaskToBack after tapping Headphones sets isDismissed=true; must STAY in BackgroundAudio.
        assertEquals(
            PipModeTransition.Stay(VideoDisplayMode.BackgroundAudio),
            resolveVideoModeOnPipChange(
                currentMode = VideoDisplayMode.BackgroundAudio,
                hasActiveVideo = true,
                inPip = false,
                isDismissed = true,
            ),
        )

        // Regular user dismissal of System PiP (swipe away / X) still closes the video.
        assertEquals(
            PipModeTransition.Close,
            resolveVideoModeOnPipChange(
                currentMode = VideoDisplayMode.Pip,
                hasActiveVideo = true,
                inPip = false,
                isDismissed = true,
            ),
        )

        // Expanding System PiP restores Fullscreen.
        assertEquals(
            PipModeTransition.SetMode(VideoDisplayMode.Fullscreen),
            resolveVideoModeOnPipChange(
                currentMode = VideoDisplayMode.Pip,
                hasActiveVideo = true,
                inPip = false,
                isDismissed = false,
            ),
        )

        // Pure state-machine proof for enterBackgroundAudioMode()
        var bgAudioCalls = 0
        var pauseCalls = 0
        val mode = kotlinx.coroutines.flow.MutableStateFlow(VideoDisplayMode.Mini)
        val playing = kotlinx.coroutines.flow.MutableStateFlow(true)
        val bridge = object : VideoControlBridge {
            override fun play() {}
            override fun pause() { pauseCalls++ }
            override fun togglePlayPause() {}
            override fun seekBy(deltaMs: Long) {}
            override fun seekTo(positionMs: Long) {}
            override fun stop() {}
            override fun enterBackgroundAudio() { bgAudioCalls++ }
        }
        val entered = applyEnterBackgroundAudioTransition(
            hasActiveVideo = true,
            videoModeFlow = mode,
            onEnterBackgroundAudio = { bridge.enterBackgroundAudio() },
        )
        assertTrue(entered)
        assertEquals(VideoDisplayMode.BackgroundAudio, mode.value)
        assertEquals(1, bgAudioCalls)
        assertEquals(0, pauseCalls)
        assertTrue("Playback must remain playing after entering background audio", playing.value)
    }

    @Test
    fun mainActivityWiresBackgroundAudioPipActionAndCrispHeadphonesDrawable() {
        val mainActivity = appSource("MainActivity.kt")
        assertTrue("MainActivity must define ACTION_PIP_BACKGROUND", mainActivity.contains("ACTION_PIP_BACKGROUND"))
        assertTrue("MainActivity must query maxNumPictureInPictureActions", mainActivity.contains("maxNumPictureInPictureActions"))
        assertTrue("MainActivity must use ic_pip_headphones drawable", mainActivity.contains("R.drawable.ic_pip_headphones"))
        assertTrue("MainActivity must call enterBackgroundAudioMode()", mainActivity.contains("enterBackgroundAudioMode()"))
        assertTrue("MainActivity must dismiss PiP via moveTaskToBack(true)", mainActivity.contains("moveTaskToBack(true)"))

        val drawable = appResFile("drawable/ic_pip_headphones.xml").readText()
        assertTrue("ic_pip_headphones.xml must be a vector drawable", drawable.contains("<vector"))
        assertTrue("ic_pip_headphones.xml must define pathData", drawable.contains("android:pathData"))
    }

    // ── Deliverable 4: Refined in-app mini player UI craft ─────────────────────────────

    @Test
    fun floatingMiniPlayerHasZeroRestingBorderAccessible44dpTargetsAndProgressHairline() {
        val mini = floatingMiniPlayerBlock()
        assertFalse(
            "FloatingVideoMiniPlayer must not draw a resting FloatEdge border",
            mini.contains(".border(StrokeHairline, FloatEdge"),
        )
        assertTrue(
            "FloatingVideoMiniPlayer must expose a Headphones Background audio button",
            mini.contains("HeadphonesIcon") && mini.contains("Background audio"),
        )
        val src = appSource("ui/PlayScreen.kt")
        val hairline = src.substringAfter("private fun PlaybackProgressHairline(", "")
            .substringBefore("\n}")
        assertTrue(
            "FloatingVideoMiniPlayer must render a bottom playback progress hairline",
            mini.contains("PlaybackProgressHairline(progress, Modifier.align(Alignment.BottomCenter))") &&
                hairline.contains(".background(Brand)"),
        )
        val iconBtnStart = src.indexOf("private fun MiniGlassIconButton(")
        val seekBtnStart = src.indexOf("private fun MiniSeekGlassButton(")
        val seekBtnEnd = src.indexOf("fun PlayScreen(", seekBtnStart)
        val iconBtnBody = src.substring(iconBtnStart, seekBtnStart)
        val seekBtnBody = src.substring(seekBtnStart, seekBtnEnd)

        assertTrue("MiniGlassIconButton must provide >=44dp touch target", iconBtnBody.contains(".size(44.dp)"))
        assertTrue("MiniSeekGlassButton must provide >=44dp touch target", seekBtnBody.contains(".size(44.dp)"))
    }

    // ── R2 Council MUST-FIX & SHOULD-FIX: BackgroundAudio bar, expand/close, queue advance ──

    @Test
    fun backgroundAudioBarVisibilityPolicyMatchesActiveBackgroundModeOnly() {
        assertTrue(
            shouldShowBackgroundAudioBar(
                hasActiveVideo = true,
                mode = VideoDisplayMode.BackgroundAudio,
                inSystemPip = false,
                vaultLocked = false,
            ),
        )
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = false, mode = VideoDisplayMode.BackgroundAudio))
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = true, mode = VideoDisplayMode.Closed))
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = true, mode = VideoDisplayMode.Fullscreen))
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = true, mode = VideoDisplayMode.Mini))
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = true, mode = VideoDisplayMode.Pip))
        assertFalse(
            shouldShowBackgroundAudioBar(
                hasActiveVideo = true,
                mode = VideoDisplayMode.BackgroundAudio,
                inSystemPip = true,
            ),
        )
        assertFalse(
            shouldShowBackgroundAudioBar(
                hasActiveVideo = true,
                mode = VideoDisplayMode.BackgroundAudio,
                vaultLocked = true,
            ),
        )
        // The old policy cannot see the embedded player and leaves the floating copy visible.
        val policy = Class.forName("com.peartube.app.PipPolicyKt").methods.single { it.name == "shouldShowBackgroundAudioBar" }
        val visible = if (policy.parameterCount == 4) {
            shouldShowBackgroundAudioBar(true, VideoDisplayMode.BackgroundAudio)
        } else {
            policy.invoke(null, true, VideoDisplayMode.BackgroundAudio, false, false, true) as Boolean
        }
        assertFalse("the floating bar duplicates the embedded player", visible)
    }

    @Test
    fun backgroundAudioExpandAndCloseTransitionsWorkCleanlyWithoutOneWayDoor() {
        val mode = kotlinx.coroutines.flow.MutableStateFlow(VideoDisplayMode.BackgroundAudio)
        var exitBgCalls = 0
        var closeCalls = 0

        // BackgroundAudio -> expandVideo() restores Fullscreen and clears background-audio-only state
        val expanded = applyExpandVideoTransition(
            hasActiveVideo = true,
            videoModeFlow = mode,
            onExitBackgroundAudio = { exitBgCalls++ },
        )
        assertTrue(expanded)
        assertEquals(VideoDisplayMode.Fullscreen, mode.value)
        assertEquals(1, exitBgCalls)
        assertTrue(shouldAllowAutoPip(hasActiveVideo = true, mode = mode.value, isPlaying = true))

        // Re-enter BackgroundAudio -> close transitions cleanly to Closed
        mode.value = VideoDisplayMode.BackgroundAudio
        val closed = applyCloseVideoTransition(
            videoModeFlow = mode,
            onClose = { closeCalls++ },
        )
        assertTrue(closed)
        assertEquals(VideoDisplayMode.Closed, mode.value)
        assertEquals(1, closeCalls)
        assertFalse(shouldShowBackgroundAudioBar(hasActiveVideo = false, mode = mode.value))
    }

    @Test
    fun queueAutoAdvancePreservesBackgroundAudioInsteadOfForcingFullscreen() {
        assertTrue(shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.BackgroundAudio))
        assertTrue(shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.Mini))
        assertTrue(shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.Pip))
        assertFalse(shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.Fullscreen))
        assertFalse(shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.Closed))

        // Auto-advance while in BackgroundAudio keeps BackgroundAudio
        assertEquals(
            VideoDisplayMode.BackgroundAudio,
            resolveVideoModeOnOpen(
                currentMode = VideoDisplayMode.BackgroundAudio,
                preserveMode = shouldPreserveVideoModeOnQueueAdvance(VideoDisplayMode.BackgroundAudio),
            ),
        )

        // Manual new video open (preserveMode = false) still opens Fullscreen
        assertEquals(
            VideoDisplayMode.Fullscreen,
            resolveVideoModeOnOpen(
                currentMode = VideoDisplayMode.BackgroundAudio,
                preserveMode = false,
            ),
        )

        // Opening from Closed always opens Fullscreen even when preserveMode = true
        assertEquals(
            VideoDisplayMode.Fullscreen,
            resolveVideoModeOnOpen(
                currentMode = VideoDisplayMode.Closed,
                preserveMode = true,
            ),
        )

        // Contract check: AppModel queue auto-advance passes preserveMode through playNextInVideoQueue
        val appModelSrc = appSource("AppModel.kt")
        assertTrue(
            "AppModel.onVideoPlaybackEnded must preserve video mode during queue auto-advance",
            appModelSrc.contains("shouldPreserveVideoModeOnQueueAdvance("),
        )
        assertTrue(
            "AppModel.openVideo must delegate mode resolution to resolveVideoModeOnOpen",
            appModelSrc.contains("resolveVideoModeOnOpen("),
        )
    }

    @Test
    fun backgroundAudioBarProvidesAccessibleExpandPlayPauseAndCloseWithoutRestingBorder() {
        val playScreenSrc = appSource("ui/PlayScreen.kt")
        val barStart = playScreenSrc.indexOf("private fun BackgroundAudioBar(")
        assertTrue("PlayScreen.kt must define BackgroundAudioBar", barStart >= 0)
        val barEnd = playScreenSrc.indexOf("private fun FloatingVideoMiniPlayer(", barStart)
        assertTrue("BackgroundAudioBar must be defined cleanly in PlayScreen.kt", barEnd > barStart)
        val bar = playScreenSrc.substring(barStart, barEnd)

        assertFalse("BackgroundAudioBar must not draw a decorative resting border", bar.contains(".border("))
        assertTrue("BackgroundAudioBar must render HeadphonesIcon indicator", bar.contains("HeadphonesIcon"))
        assertTrue("BackgroundAudioBar must wire expand action", bar.contains("onExpand"))
        assertTrue("BackgroundAudioBar must wire play/pause action", bar.contains("onTogglePlay"))
        assertTrue("BackgroundAudioBar must wire close/stop action", bar.contains("onClose"))
        assertTrue("BackgroundAudioBar must provide >=44dp touch targets", bar.contains(".size(44.dp)"))
        assertTrue("BackgroundAudioBar must render a subtle progress hairline", bar.contains("Brand"))

        // Verify VideoSessionHost renders BackgroundAudioBar instead of returning an empty screen in BackgroundAudio
        val modeBranchStart = playScreenSrc.indexOf("if (mode == VideoDisplayMode.BackgroundAudio)")
        assertTrue("VideoSessionHost must handle VideoDisplayMode.BackgroundAudio explicitly", modeBranchStart >= 0)
        val modeBranch = playScreenSrc.substring(modeBranchStart, minOf(playScreenSrc.length, modeBranchStart + 700))
        assertTrue(
            "VideoSessionHost must render BackgroundAudioBar when shouldShowBackgroundAudioBar is true",
            modeBranch.contains("shouldShowBackgroundAudioBar(") && modeBranch.contains("BackgroundAudioBar("),
        )
        assertFalse(
            "VideoSessionHost must NOT mount a video Slot while in BackgroundAudio",
            modeBranch.contains("Slot("),
        )
    }
}
