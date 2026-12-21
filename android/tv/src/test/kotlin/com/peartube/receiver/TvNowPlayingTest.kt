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
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.player.tv.MiniPlayer
import com.peartube.player.tv.TvPlayer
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
            }
            checkBar()
            rule.onNodeWithText(TvTab.Library.label).performSemanticsAction(SemanticsActions.RequestFocus).assertIsFocused()
            press(Key.DirectionUp)
            launcher.assertIsDisplayed().assertIsFocused()
            press(Key.DirectionLeft)
            cast.assertIsFocused()
            checkBar()
            press(Key.DirectionUp)
            launcher.assertIsFocused()
            press(Key.DirectionCenter)
            expand.assertIsDisplayed().assertIsFocused()
            launcher.assertIsDisplayed()
            captureIfRequested(content, guest)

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

    private fun captureIfRequested(content: View, guest: Boolean) {
        val path = System.getenv("PEARTUBE_TV_SCREENSHOT_DIR")?.takeIf { it.isNotBlank() } ?: return
        val directory = File(path).apply { mkdirs() }
        val image = Bitmap.createBitmap(content.width, content.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { content.draw(Canvas(image)) }
        val name = if (guest) "android-tv-now-playing-guest" else "android-tv-now-playing-controls"
        directory.resolve("$name.png").outputStream().use {
            assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it))
        }
    }
}
