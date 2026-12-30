package com.peartube.receiver

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.platform.app.InstrumentationRegistry
import androidx.compose.ui.unit.dp
import com.peartube.player.tv.MiniPlayer
import com.peartube.player.tv.TvPlayer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
@OptIn(ExperimentalTestApi::class, ExperimentalComposeUiApi::class)
class TvMiniPlayerTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var controller: ActivityController<ComponentActivity>
    private lateinit var player: TvPlayer
    private lateinit var video: Rect
    private var session by mutableStateOf(1L)
    private var obscured by mutableStateOf(false)
    private var covered by mutableStateOf(false)
    private var duration by mutableStateOf(0L)
    private var playing by mutableStateOf(false)
    private var toggles = 0
    private var closes = 0
    private var browserBacks = 0

    private val nowPlaying = "tv.nowPlaying"
    private val expand = "tv.mini.expand"
    private val toggle = "tv.mini.toggle"
    private val close = "tv.mini.close"

    private fun showMini(withDetails: Boolean = false) {
        // Robolectric starts native graphics in touch mode. A TV remote uses D-pad focus.
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = controller.get()
        activity.onBackPressedDispatcher.addCallback(activity) { browserBacks++ }
        activity.findViewById<View>(android.R.id.content).setBackgroundColor(android.graphics.Color.BLACK)
        activity.setContent {
            val presentation = TvPlayer.start(session)
            SideEffect { player = presentation }
            if (presentation.minimized) {
                presentation.MiniPlayer(
                    title = "A long title that should fit in the corner without pushing the playback controls off screen",
                    playing = playing,
                    buffering = false,
                    positionMs = 45_000L,
                    durationMs = duration,
                    onToggle = {
                        toggles++
                        playing = !playing
                    },
                    onClose = { closes++ },
                    onBounds = { left, top, width, height, _ ->
                        video = Rect(left.toFloat(), top.toFloat(), (left + width).toFloat(), (top + height).toFloat())
                    },
                    obscured = obscured,
                    videoCovered = covered,
                ) {
                    var saved by remember { mutableStateOf(false) }
                    Box(Modifier.fillMaxSize().background(Color(0xff18212e)).padding(32.dp)) {
                        Button(
                            onClick = presentation::showControls,
                            modifier = Modifier.align(Alignment.TopEnd).testTag(nowPlaying),
                        ) { Text("Now playing") }
                        Button(
                            onClick = { saved = false },
                            modifier = Modifier.align(Alignment.BottomStart).size(240.dp, 120.dp).testTag("left"),
                        ) { Text("Library") }
                        Button(
                            onClick = { saved = true },
                            modifier = Modifier.align(Alignment.BottomEnd).size(240.dp, 120.dp).testTag("right"),
                        ) { Text(if (saved) "Saved" else "Save") }
                        if (withDetails) {
                            var open by remember { mutableStateOf(false) }
                            Button(
                                onClick = { open = !open },
                                modifier = Modifier.align(Alignment.BottomCenter).testTag("details")
                                    .then(if (open) Modifier.fillMaxSize() else Modifier.size(180.dp, 120.dp)),
                            ) { Text(if (open) "Collapse details" else "Details") }
                        }
                    }
                }
            }
        }
        rule.runOnIdle { player.minimize() }
        // Start the journey on the attached browser. Every subsequent focus change must come from the remote.
        node(nowPlaying).performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
        node("tv.mini").assertIsDisplayed()
    }

    @After
    fun tearDown() {
        if (::controller.isInitialized) controller.pause().stop().destroy()
    }

    private fun node(tag: String) = rule.onNodeWithTag(tag)
    private fun press(key: Key) = rule.onRoot().performKeyInput { pressKey(key) }

    private fun back() {
        rule.runOnIdle {
            controller.get().dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_BACK))
            controller.get().dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_BACK))
        }
        rule.waitForIdle()
    }

    private fun openControls() {
        press(Key.DirectionCenter)
        node(expand).assertIsFocused()
    }

    @Test
    fun okExpandsWithoutChangingPlayback() {
        showMini()
        openControls()
        press(Key.DirectionRight)
        node(toggle).assertIsFocused()
        press(Key.DirectionLeft)
        node(expand).assertIsFocused()
        press(Key.DirectionCenter)
        rule.runOnIdle {
            assertFalse(player.minimized)
            assertFalse(player.controlsVisible)
            assertEquals(0, toggles)
            assertEquals(0, closes)
        }
        node("tv.mini").assertDoesNotExist()
    }

    @Test
    fun okOnPlayResumesWithoutExpandingOrClosing() {
        showMini()
        openControls()
        press(Key.DirectionRight)
        node(toggle).assertIsFocused()
        press(Key.DirectionCenter)
        rule.runOnIdle {
            assertTrue(playing)
            assertTrue(player.minimized)
            assertEquals(1, toggles)
            assertEquals(0, closes)
        }
    }

    @Test
    fun arrowsStayInTheControlsAndOkClosesExactlyOnce() {
        showMini()
        openControls()
        press(Key.DirectionDown)
        node(expand).assertIsFocused()
        press(Key.DirectionRight)
        press(Key.DirectionRight)
        node(close).assertIsFocused()
        press(Key.DirectionCenter)
        rule.runOnIdle {
            assertEquals(0, toggles)
            assertEquals(1, closes)
        }
    }

    @Test
    fun backRestoresTheFocusedBrowserItemAndDoesNotAlsoNavigate() {
        showMini()
        press(Key.DirectionDown)
        node("right").assertIsFocused()
        rule.runOnIdle { player.showControls() }
        node(expand).assertIsFocused()
        back()
        node("right").assertIsFocused()
        assertFalse(player.controlsVisible)
        assertEquals(0, browserBacks)
        back()
        assertEquals(1, browserBacks)
    }

    @Test
    fun modalHidesTheMiniWithoutRecreatingTheBrowser() {
        showMini()
        press(Key.DirectionDown)
        press(Key.DirectionCenter)
        rule.onNodeWithText("Saved").assertIsDisplayed()
        rule.runOnIdle { player.showControls() }
        node(expand).assertIsFocused()
        rule.runOnIdle { obscured = true }
        for (tag in listOf("tv.mini", expand, toggle, close)) node(tag).assertDoesNotExist()
        rule.onNodeWithText("Saved").assertIsDisplayed()
        rule.runOnIdle { obscured = false }
        node("tv.mini").assertIsDisplayed()
        rule.onNodeWithText("Saved").assertIsDisplayed()
    }

    @Test
    fun updatedMetadataKeepsControlsButANewSessionStartsFullscreen() {
        showMini()
        openControls()
        rule.runOnIdle { duration = 120_000L }
        node(expand).assertIsFocused()
        rule.runOnIdle { session++ }
        node("tv.mini").assertDoesNotExist()
        assertFalse(player.minimized)
        assertFalse(player.controlsVisible)
    }

    @Test
    fun underlayMovesAwayFromFocusInBothDirections() {
        showMini()
        // onBounds supplies window coordinates, including the activity's system-bar offset.
        val screen = rule.onRoot().fetchSemanticsNode().boundsInWindow
        fun checkCorner(right: Boolean, focused: String) {
            val card = node(focused).assertIsFocused().fetchSemanticsNode().boundsInWindow
            assertTrue(video.width > 0 && video.height > 0)
            assertTrue("$video is outside $screen", video.left >= screen.left && video.top >= screen.top &&
                video.right <= screen.right && video.bottom <= screen.bottom)
            assertTrue(video.center.y > screen.center.y)
            assertEquals(right, video.center.x > screen.center.x)
            assertFalse(video.overlaps(card))
        }
        checkCorner(true, nowPlaying)
        press(Key.DirectionDown)
        checkCorner(false, "right")
        press(Key.DirectionLeft)
        checkCorner(true, "left")
        press(Key.DirectionRight)
        checkCorner(false, "right")
    }

    @Test
    fun crossingTheShelfKeepsTheClearCornerAndFullSizeFocusCoversThePicture() {
        showMini(withDetails = true)
        val original = video
        press(Key.DirectionDown)
        node("right").assertIsFocused()
        val moved = video
        assertTrue(moved.right < original.left)
        press(Key.DirectionLeft)
        node("details").assertIsFocused()
        assertEquals(moved, video)
        press(Key.DirectionCenter)
        node("details").assertIsFocused()
        node("tv.mini").assertDoesNotExist()
        assertTrue(player.minimized)
        press(Key.DirectionCenter)
        node("tv.mini").assertIsDisplayed()
        assertEquals(moved, video)
        press(Key.DirectionRight)
        node("right").assertIsFocused()
        press(Key.DirectionUp)
        node(nowPlaying).assertIsFocused()
        assertEquals(original, video)
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun nativeLayoutsKeepTheVideoVisibleWhenTheControlsOpen() {
        val directory = System.getenv("PEARTUBE_TV_SCREENSHOT_DIR")?.takeIf { it.isNotBlank() }
            ?.let { File(it).apply { mkdirs() } }
        showMini()
        val content = controller.get().findViewById<ViewGroup>(android.R.id.content)
        val overlay = content.getChildAt(0)
        val image = Bitmap.createBitmap(content.width, content.height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(image)
        val origin = IntArray(2)
        fun capture(name: String) {
            // Draw the real overlay without its opaque parent. Bounds alone pass even when the
            // browser paints over the video. Sample away from the controls, caption and badge.
            rule.runOnIdle {
                image.eraseColor(android.graphics.Color.TRANSPARENT)
                overlay.getLocationInWindow(origin)
                overlay.draw(canvas)
            }
            val hole = video.translate(-origin[0].toFloat(), -origin[1].toFloat())
            assertTrue(hole.width > 0 && hole.height > 0)
            assertTrue(hole.left >= 0 && hole.right <= image.width && hole.top >= 0 && hole.bottom <= image.height)
            assertEquals(255, android.graphics.Color.alpha(image.getPixel(image.width / 2, image.height / 2)))
            // No browser, dimming scrim or action may cover the central picture, even on focus.
            for (y in 2..8) for (x in 1..9) {
                val pixel = image.getPixel((hole.left + hole.width * x / 10).toInt(), (hole.top + hole.height * y / 10).toInt())
                assertEquals("$name: video obscured at $x,$y", 0, android.graphics.Color.alpha(pixel))
            }
            if (directory == null) return
            rule.runOnIdle { content.draw(canvas) }
            directory.resolve("$name.png").outputStream().use {
                assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
            }
        }
        capture("android-tv-mini-paused-unknown-duration")
        openControls()
        capture("android-tv-mini-controls-long-title")
        back()
        press(Key.DirectionDown)
        node("right").assertIsFocused()
        rule.runOnIdle {
            duration = 120_000L
            playing = true
        }
        capture("android-tv-mini-avoiding-focus")
    }

    @Test
    @GraphicsMode(GraphicsMode.Mode.NATIVE)
    fun aLostVideoIsBlackInTheCornerUntilThereIsAPictureAgain() {
        showMini()
        val overlay = controller.get().findViewById<ViewGroup>(android.R.id.content).getChildAt(0)
        val image = Bitmap.createBitmap(overlay.width, overlay.height, Bitmap.Config.ARGB_8888)
        val origin = IntArray(2)
        fun center(): Int {
            rule.runOnIdle {
                image.eraseColor(android.graphics.Color.TRANSPARENT)
                overlay.getLocationInWindow(origin)
                overlay.draw(Canvas(image))
            }
            return image.getPixel((video.center.x - origin[0]).toInt(), (video.center.y - origin[1]).toInt())
        }
        assertEquals(android.graphics.Color.TRANSPARENT, center())
        rule.runOnIdle { covered = true }
        assertEquals(android.graphics.Color.BLACK, center())
        openControls()
        node(close).assertExists()
        assertEquals(android.graphics.Color.BLACK, center())
        rule.runOnIdle { covered = false }
        assertEquals(android.graphics.Color.TRANSPARENT, center())
    }
}
