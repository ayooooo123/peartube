package com.peartube.receiver

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.KeyEvent
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.LayoutDirection
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.app.Settings
import com.peartube.app.player.PlayerState
import com.peartube.player.tv.MiniPlayer
import com.peartube.player.tv.TvPlaybackHUD
import com.peartube.player.tv.TvPlayer
import com.peartube.player.tv.TvPlayerAction
import com.peartube.player.tv.TvTransport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.util.Calendar

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w960dp-h540dp-land-tvdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@OptIn(ExperimentalTestApi::class, ExperimentalComposeUiApi::class)
class TvNowPlayingTest {
    @get:Rule val rule = createEmptyComposeRule()

    @Test
    fun upFromLibraryOpensNowPlayingAndBackReturnsToTheLauncherBeforeExpand() = browse(guest = false)

    @Test
    fun aGuestCanReachCastBesideTheQueueAndVideoLauncher() = browse(guest = true)

    @Test
    fun closeReturnsToTheCurrentLibraryTabAndTheNextArrowStillWorks() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            val context = activity.applicationContext
            Settings(tracker = "a".repeat(64)).save(File(context.noBackupFilesDir, "cast"))
            val model = TvModel(context, ReceiverWorker(context))
            model.selectTab(TvTab.Library)
            var open by mutableStateOf(true)
            var covered by mutableStateOf(false)
            var placed = false
            activity.setContent {
                val player = TvPlayer.start(if (open) 1L else 0L)
                if (open && !player.minimized) {
                    SideEffect { player.minimize() }
                } else {
                    player.Browse(
                        model = model, title = "A walk along the coast", state = PlayerState(),
                        obscured = covered, onVideoObscured = { covered = it },
                        onExitApp = { error("Close exited the app") },
                        onToggle = { error("Close changed playback") },
                        onClose = {
                            check(open)
                            open = false
                        },
                        onBounds = { _, _, width, height, _ -> placed = width > 0 && height > 0 },
                    )
                }
            }
            fun press(key: Key) = rule.onRoot().performKeyInput { pressKey(key) }
            val library = rule.onNodeWithText(TvTab.Library.label)
            val launcher = rule.onNodeWithTag("tv.nowPlaying")
            rule.onNodeWithText("Movies (0)").assertIsDisplayed()
            library.performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
            press(Key.DirectionUp)
            launcher.assertIsFocused()
            press(Key.DirectionCenter)
            rule.onNodeWithTag("tv.mini.expand").assertIsFocused()
            press(Key.DirectionRight)
            press(Key.DirectionRight)
            rule.onNodeWithTag("tv.mini.close").assertIsFocused()
            press(Key.DirectionCenter)
            launcher.assertDoesNotExist()
            rule.onNodeWithTag("tv.mini").assertDoesNotExist()
            rule.runOnIdle {
                assertTrue(placed)
                assertFalse(open)
            }
            rule.mainClock.advanceTimeBy(500)
            library.assertIsFocused()
            rule.onNodeWithText("Movies (0)").assertIsDisplayed()
            press(Key.DirectionRight)
            rule.onNodeWithText(TvTab.Discover.label).assertIsFocused()
            press(Key.DirectionLeft)
            library.assertIsFocused()
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    fun onlyAHealthyPlayingOrPausedSessionCanEnterTheCornerOnBack() {
        fun exit(state: PlayerState, allowed: Boolean, countdown: Boolean = false, recovering: Boolean = false) {
            val player = TvPlayer()
            var stops = 0
            var entries = 0
            val canMinimize = state.canEnterCorner(countdown, recovering)
            val action = TvStateLogic.playerBackAction(
                scrubPending = false, upNextCountdown = countdown, sheetOpen = false,
                skipPromptWithHudHidden = false, hudVisibleWhilePlaying = false,
            )
            if (countdown) assertEquals(TvStateLogic.PlayerBack.CancelUpNext, action)
            else assertEquals(TvStateLogic.PlayerBack.Stop, action)
            player.leaveFullscreen(canMinimize, { stops++ }) { entries++ }
            if (allowed) player.leaveFullscreen(canMinimize, { stops++ }) { entries++ }
            assertEquals(allowed, player.minimized)
            assertEquals(if (allowed) 1 else 0, entries)
            assertEquals(if (allowed) 0 else 1, stops)
        }
        val paused = PlayerState(playing = false, buffering = false)
        exit(paused, true)
        exit(paused.copy(playing = true), true)
        exit(paused.copy(ended = true), false)
        exit(paused.copy(error = "Source unavailable"), false)
        exit(paused, false, countdown = true)
        exit(paused, false, recovering = true)
    }

    @Test
    fun mediaButtonsActOnceWithoutOpeningTheFullscreenHudOrStealingBrowserArrows() {
        val player = TvPlayer()
        val events = mutableListOf<String>()
        fun send(code: Int, repeat: Int = 0, action: Int = KeyEvent.ACTION_DOWN) = player.handleMediaButton(
            KeyEvent(0L, 0L, action, code, repeat),
            onInteraction = { events.add("hud") }, onPlay = { events.add("play") },
            onPause = { events.add("pause") }, onToggle = { events.add("toggle") }, onStop = { events.add("stop") },
        )
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_PAUSE))
        player.minimize()
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, repeat = 1))
        assertFalse(send(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, action = KeyEvent.ACTION_UP))
        assertFalse(send(KeyEvent.KEYCODE_DPAD_RIGHT))
        assertFalse(send(KeyEvent.KEYCODE_BACK))
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_PLAY))
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_PAUSE))
        assertTrue(player.minimized)
        assertFalse(player.controlsVisible)
        assertTrue(send(KeyEvent.KEYCODE_MEDIA_STOP))
        assertEquals(listOf("hud", "pause", "toggle", "play", "pause", "stop"), events)
    }

    @Test
    fun fullscreenRemoteReachesEachActionAndKeepsStopAndNextWithoutMinimizeAfterFailure() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            val content = activity.findViewById<View>(android.R.id.content)
            content.setBackgroundColor(android.graphics.Color.BLACK)
            val player = TvPlayer()
            var state by mutableStateOf(PlayerState(playing = false, buffering = false, positionMs = 935_000L, durationMs = 3_600_000L))
            // With 44:25 remaining, skipping back ten seconds moves the finish across 21:00.
            val now = Calendar.getInstance().apply {
                clear()
                set(2026, Calendar.NOVEMBER, 28, 20, 15, 30)
            }
            val clock = TvClockState(now.timeInMillis, is24Hour = true)
            val events = mutableListOf<String>()
            activity.setContent {
                val healthy = state.canEnterCorner(countdown = false, recovering = false)
                TvPlaybackHUD(
                    player = player, title = "A walk along the coast", wallClock = clock.wallClockText,
                    endsAt = clock.playbackEnd(state), canMinimize = healthy, scrim = TvPlayerScrim,
                    onChapters = { events.add("chapters") },
                    timeline = {
                        TvSeekBar(positionMs = state.positionMs, durationMs = state.durationMs,
                            onSeek = { error("Action triggered a timeline seek") }, onInteraction = {})
                    },
                    transport = {
                        TvTransport(
                            player = player, playing = state.playing, canMinimize = healthy,
                            onToggle = { state = state.copy(playing = !state.playing) },
                            onSkip = { delta -> state = state.copy(positionMs = state.positionMs + delta) },
                            onMinimize = { player.minimize() }, onStop = { events.add("stop") },
                            main = listOf("Audio", "Subtitles", "Chapters", "Sources", "Next").map { label ->
                                TvPlayerAction(label) { events.add(label.lowercase()) }
                            },
                            extra = listOf("Up Next (12)", "Save to Home Relay", "Save to PearTube", "Info").map { label ->
                                TvPlayerAction(label, busy = label == "Save to PearTube") { events.add(label.lowercase()) }
                            },
                        )
                    },
                )
            }
            fun press(key: Key) = rule.onRoot().performKeyInput { pressKey(key) }
            fun focus(label: String) {
                val node = rule.onNodeWithContentDescription(label).assertIsFocused().assertIsDisplayed().fetchSemanticsNode()
                assertTrue("Clipped $label", node.boundsInWindow.width + 1f >= node.size.width)
            }
            rule.onNodeWithContentDescription("Play").performSemanticsAction(SemanticsActions.RequestFocus)
            focus("Play")
            rule.onAllNodesWithText("Ends at", substring = true).assertCountEquals(1)
            rule.onNodeWithText("Ends at 20:59").assertIsDisplayed()
            captureIfRequested(content, "android-tv-fullscreen")
            press(Key.DirectionCenter)
            focus("Pause")
            rule.onNodeWithText("Back twice to browse").assertIsDisplayed()
            for (label in listOf("Audio", "Subtitles", "Chapters", "Sources", "Next", "More controls")) {
                rule.onNodeWithContentDescription("Stop").assertDoesNotExist()
                press(Key.DirectionRight)
                focus(label)
            }
            // Down reaches the seek bar first, then the chapters. Up returns to the button it left.
            press(Key.DirectionDown)
            rule.onNodeWithContentDescription("More controls").assertIsNotFocused()
            rule.runOnIdle { assertEquals(emptyList<String>(), events) }
            press(Key.DirectionDown)
            press(Key.DirectionUp)
            focus("More controls")
            press(Key.DirectionCenter)
            focus("Skip back 10 seconds")
            rule.onNodeWithContentDescription("Audio").assertDoesNotExist()
            rule.onNodeWithText("Back twice to browse").assertDoesNotExist()
            captureIfRequested(content, "android-tv-fullscreen-more")
            press(Key.DirectionCenter)
            rule.runOnIdle { assertEquals(925_000L, state.positionMs) }
            rule.onNodeWithText("Ends at 21:00").assertIsDisplayed()
            press(Key.DirectionRight)
            focus("Skip forward 10 seconds")
            press(Key.DirectionCenter)
            rule.runOnIdle { assertEquals(935_000L, state.positionMs) }
            rule.onNodeWithText("Ends at 20:59").assertIsDisplayed()
            press(Key.DirectionRight)
            focus("Minimize player")
            for (label in listOf("Up Next (12)", "Save to Home Relay", "Save to PearTube", "Info", "Stop", "Fewer controls")) {
                press(Key.DirectionRight)
                focus(label)
                // A busy save keeps the focus and drops the press.
                if (label == "Save to PearTube" || label == "Info") press(Key.DirectionCenter)
            }
            press(Key.DirectionCenter)
            focus("More controls")
            press(Key.DirectionLeft)
            focus("Next")
            press(Key.DirectionCenter)
            press(Key.DirectionRight)
            press(Key.DirectionCenter)
            repeat(2) { press(Key.DirectionRight) }
            focus("Minimize player")
            press(Key.DirectionCenter)
            rule.runOnIdle {
                assertTrue(player.minimized)
                assertFalse(player.moreOpen)
                assertEquals(listOf("chapters", "info", "next"), events)
                player.expand()
                state = state.copy(error = "Source unavailable")
            }
            rule.onNodeWithContentDescription("Next").assertIsDisplayed()
            for (label in listOf("Play", "Pause", "Skip forward 10 seconds", "Minimize player")) {
                rule.onNodeWithContentDescription(label).assertDoesNotExist()
            }
            rule.onNodeWithContentDescription("Stop").performSemanticsAction(SemanticsActions.RequestFocus)
            focus("Stop")
            press(Key.DirectionCenter)
            rule.runOnIdle { assertEquals(listOf("chapters", "info", "next", "stop"), events) }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    @Test
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    fun largeTypeBufferingInRtlMirrorsTheCornerAndPhysicalArrowOrder() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            val content = activity.findViewById<View>(android.R.id.content)
            content.setBackgroundColor(android.graphics.Color.BLACK)
            val player = TvPlayer().apply { minimize(); showControls() }
            var videoRight = 0
            var videoTop = 0
            activity.setContent {
                CompositionLocalProvider(
                    LocalLayoutDirection provides LayoutDirection.Rtl,
                    LocalDensity provides Density(LocalDensity.current.density, fontScale = 1.45f),
                ) {
                    player.MiniPlayer(
                        title = "رحلة طويلة على طول الساحل", playing = false, buffering = true,
                        positionMs = 935_000L, durationMs = 3_600_000L,
                        onToggle = { error("Arrow toggled playback") }, onClose = { error("Arrow closed playback") },
                        onBounds = { x, y, w, _, _ -> videoRight = x + w; videoTop = y },
                    ) { Box(Modifier.fillMaxSize().background(TvBg)) }
                }
            }
            fun focused(tag: String) {
                val node = rule.onNodeWithTag("tv.mini.$tag").assertIsFocused().assertIsDisplayed().fetchSemanticsNode()
                assertTrue(node.boundsInWindow.bottom <= videoTop)
                assertTrue(node.boundsInWindow.width + 1f >= node.size.width)
            }
            focused("expand")
            assertTrue(videoRight in 1 until content.width / 2)
            rule.onNodeWithText("Buffering").assertIsDisplayed()
            rule.onNodeWithText("15:35 / 1:00:00").assertIsDisplayed()
            captureIfRequested(content, "android-tv-rtl-buffering")
            rule.onRoot().performKeyInput { pressKey(Key.DirectionLeft) }
            focused("toggle")
            rule.onRoot().performKeyInput { pressKey(Key.DirectionLeft) }
            focused("close")
            rule.onRoot().performKeyInput { pressKey(Key.DirectionRight) }
            focused("toggle")
        } finally {
            controller.pause().stop().destroy()
        }
    }

    private fun browse(guest: Boolean) {
        // Robolectric starts native graphics in touch mode. A TV remote uses D-pad focus.
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            val activity = controller.setup().windowFocusChanged(true).get()
            activity.onBackPressedDispatcher.addCallback(activity) { error("Back escaped to the browser") }
            val content = activity.findViewById<View>(android.R.id.content)
            content.setBackgroundColor(android.graphics.Color.BLACK)
            lateinit var player: TvPlayer
            val evening = Calendar.getInstance().apply {
                clear()
                set(2026, Calendar.NOVEMBER, 28, 22, 58)
            }.let { TvClockState(it.timeInMillis, is24Hour = false) }
            activity.setContent {
                val presentation = TvPlayer.start(1L)
                SideEffect { player = presentation }
                if (presentation.minimized) {
                    presentation.MiniPlayer(
                        title = "A walk along the coast",
                        playing = true,
                        buffering = false,
                        positionMs = 83_000L,
                        durationMs = 312_000L,
                        onToggle = { error("Unexpected playback toggle") },
                        onClose = { error("Unexpected close") },
                        onBounds = { _, _, _, _, _ -> },
                    ) {
                        val tabs = remember { TvTab.entries.associateWith { FocusRequester() } }
                        val launcher = remember { FocusRequester() }
                        Box(Modifier.fillMaxSize().background(TvBg)) {
                            CompositionLocalProvider(LocalTvClock provides evening) {
                                TvTopNavBar(
                                    activeTab = TvTab.Library,
                                    tabFocusRequesters = tabs,
                                    castActive = false,
                                    peerCount = 0L,
                                    queuedCount = 2,
                                    onSelectTab = { error("Unexpected tab selection: $it") },
                                    onOpenQueue = { error("Unexpected queue navigation") },
                                    onOpenCastQr = { error("Unexpected cast navigation") },
                                    showLinkTv = guest,
                                    onLinkTv = { error("Unexpected link navigation") },
                                    videoLauncher = launcher,
                                    onOpenVideoPlayer = presentation::showControls,
                                )
                            }
                        }
                    }
                }
            }

            val session = rule.runOnIdle { player.also { it.minimize() } }
            fun press(key: Key) = rule.onRoot().performKeyInput { pressKey(key) }
            val launcher = rule.onNodeWithTag("tv.nowPlaying")
            val expand = rule.onNodeWithTag("tv.mini.expand")
            val cast = rule.onNodeWithContentDescription("Cast")
            val queue = rule.onNodeWithContentDescription("Queue (2)")
            fun checkBar() {
                for (action in listOf(queue, cast, launcher)) {
                    val node = action.assertIsDisplayed().fetchSemanticsNode()
                    assertTrue("Clipped top bar action: $node", node.boundsInWindow.width + 1f >= node.size.width)
                }
                if (guest) rule.onNodeWithText("Link TV").assertIsDisplayed()
                // The widest 12-hour clock. A guest's Link TV button takes its place.
                val time = rule.onNodeWithText("10:58 PM")
                if (guest) time.assertDoesNotExist()
                else time.assertIsDisplayed().fetchSemanticsNode().let {
                    assertTrue("Clipped clock: $it", it.boundsInWindow.width + 1f >= it.size.width)
                }
            }
            checkBar()
            rule.onNodeWithText(TvTab.Library.label).performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
            press(Key.DirectionUp)
            launcher.assertIsDisplayed().assertIsFocused()
            press(Key.DirectionLeft)
            cast.assertIsFocused()
            checkBar()
            press(Key.DirectionRight)
            launcher.assertIsFocused()
            press(Key.DirectionLeft)
            cast.assertIsFocused()
            press(Key.DirectionUp)
            launcher.assertIsFocused()
            press(Key.DirectionCenter)
            expand.assertIsDisplayed().assertIsFocused()
            launcher.assertIsDisplayed()
            captureIfRequested(content, if (guest) "android-tv-now-playing-guest" else "android-tv-now-playing-controls")

            rule.runOnIdle {
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK))
                activity.dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK))
            }
            launcher.assertIsDisplayed().assertIsFocused()
            rule.onNodeWithTag("tv.mini").assertIsDisplayed()
            rule.runOnIdle {
                assertSame(session, player)
                assertTrue(player.minimized)
                assertFalse(player.controlsVisible)
            }

            press(Key.DirectionCenter)
            expand.assertIsFocused()
            press(Key.DirectionCenter)
            rule.onNodeWithTag("tv.mini").assertDoesNotExist()
            rule.runOnIdle {
                assertSame(session, player)
                assertFalse(player.minimized)
                assertFalse(player.controlsVisible)
            }
        } finally {
            controller.pause().stop().destroy()
        }
    }

    private fun captureIfRequested(content: View, name: String) {
        val path = System.getenv("PEARTUBE_TV_SCREENSHOT_DIR")?.takeIf { it.isNotBlank() } ?: return
        val directory = File(path).apply { mkdirs() }
        val image = Bitmap.createBitmap(content.width, content.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { content.draw(Canvas(image)) }
        directory.resolve("$name.png").outputStream().use {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }
}
