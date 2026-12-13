package com.peartube.app

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.test.click
import androidx.compose.ui.test.doubleClick
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.compose.ui.unit.dp
import com.peartube.app.player.PlayerHost
import com.peartube.app.ui.FloatingVideoMiniPlayer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class MiniPlayerTouchTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val events = mutableListOf<Any>()
    private val feedback = object : HapticFeedback {
        override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
            events += hapticFeedbackType
        }
    }
    private val pause get() = rule.onNodeWithContentDescription("Pause video")

    @Before fun showPlayer() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        val host = PlayerHost(activity)
        activity.setContent {
            CompositionLocalProvider(LocalHapticFeedback provides feedback) {
                FloatingVideoMiniPlayer(
                    host, "Video", 16f / 9f, playing = true, busy = false, hasFirstFrame = true,
                    error = null, progress = 0.5f, bottomClearance = 12.dp,
                    onExpand = { events += "expand" }, onSendToBackground = { events += "background" },
                    onTogglePlay = { events += "toggle" }, onSeekBack = { events += "back" },
                    onSeekForward = { events += "forward" }, onClose = { events += "close" },
                    onCutoutProviderChanged = {}, onSourceRectChanged = {},
                )
            }
        }
        rule.waitForIdle()
    }

    private fun assertExpanded() {
        rule.mainClock.advanceTimeBy(500)
        rule.runOnIdle { assertEquals(listOf(HapticFeedbackType.LongPress, "expand"), events) }
        pause.assertDoesNotExist()
        rule.onNodeWithContentDescription("Back 10 seconds").assertDoesNotExist()
        rule.onNodeWithContentDescription("Forward 10 seconds").assertDoesNotExist()
    }

    private fun doubleTap(description: String) {
        rule.onNodeWithContentDescription(description).performTouchInput { doubleClick() }
        assertExpanded()
    }

    @Test fun doubleTapPause() = doubleTap("Pause video")
    @Test fun doubleTapBack() = doubleTap("Back 10 seconds")
    @Test fun doubleTapForward() = doubleTap("Forward 10 seconds")

    @Test fun doubleTapHiddenControls() {
        val point = pause.fetchSemanticsNode().boundsInRoot.center
        rule.mainClock.advanceTimeBy(3500)
        pause.assertDoesNotExist()
        rule.onRoot().performTouchInput { doubleClick(point) }
        assertExpanded()
    }

    @Test fun singleTapTogglesControls() {
        val point = rule.onNodeWithText("Video").fetchSemanticsNode().boundsInRoot.center
        rule.onRoot().performTouchInput { click(point) }
        rule.mainClock.advanceTimeBy(600)
        pause.assertDoesNotExist()
        rule.onRoot().performTouchInput { click(point) }
        rule.mainClock.advanceTimeBy(600)
        pause.assertExists()
        rule.runOnIdle { assertTrue(events.isEmpty()) }
    }

    @Test fun singleTapsAndDrag() {
        for (name in listOf("Pause video", "Back 10 seconds", "Forward 10 seconds")) {
            rule.onNodeWithContentDescription(name).performTouchInput { click() }
            rule.mainClock.advanceTimeBy(400)
        }
        val start = pause.fetchSemanticsNode().boundsInRoot.center
        rule.onRoot().performTouchInput { swipe(start, Offset(start.x, height * 0.25f), 300) }
        rule.waitForIdle()
        assertTrue(pause.fetchSemanticsNode().boundsInRoot.center.y < start.y)
        rule.runOnIdle {
            assertEquals(listOf("toggle", "back", "forward", HapticFeedbackType.TextHandleMove), events)
        }
    }
}
