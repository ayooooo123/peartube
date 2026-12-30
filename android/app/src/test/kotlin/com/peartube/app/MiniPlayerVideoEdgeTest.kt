package com.peartube.app

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.InspectableValue
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import com.peartube.app.player.PlayerHost
import com.peartube.app.ui.MiniPlayerContent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.roundToInt

/**
 * The mini player's box is a hole in the UI over the video SurfaceView: nothing opaque covers its
 * inside. Its drop shadow must stay outside the box, or it shows over the video as a dark border.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class MiniPlayerVideoEdgeTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity

    @Before fun showPlayer() {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        val host = PlayerHost(activity)
        activity.setContent {
            Box(Modifier.fillMaxSize().background(Color.White)) {
                MiniPlayerContent(
                    host, "Video", 16f / 9f, playing = true, busy = false, hasFirstFrame = true,
                    error = null, progress = 0f, bottomClearance = 12.dp,
                    onExpand = {}, onSendToBackground = {}, onTogglePlay = {}, onSeekBack = {},
                    onSeekForward = {}, onClose = {}, onCutoutProviderChanged = {}, onSourceRectChanged = {},
                )
            }
        }
        // The controls hide 3 s after they show while playing; then only the video shows in the box.
        rule.mainClock.advanceTimeBy(4_000)
        rule.waitForIdle()
    }

    // The renderer paints a layer shadow's inner fade under its caster. Over the video, that fade is visible.
    @Test fun videoBoxCastsNoLayerShadow() {
        val layerShadows = rule.onNodeWithTag("videoMiniPlayer").fetchSemanticsNode().layoutInfo.getModifierInfo()
            .map { it.modifier }
            .filterIsInstance<InspectableValue>()
            .filter { value ->
                value.nameFallback == "shadow" ||
                    value.inspectableElements.any { it.name == "shadowElevation" && (it.value as? Float ?: 0f) > 0f }
            }
        assertEquals("layer shadows on the video box", emptyList<Any>(), layerShadows.map { it.nameFallback })
    }

    @Test fun shadowShowsOutsideTheBoxAndNeverInside() {
        val box = rule.onNodeWithTag("videoMiniPlayer").fetchSemanticsNode().boundsInWindow
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        val midY = box.center.y.roundToInt()
        val inside = image.getPixel(box.left.roundToInt() + 2, midY)
        assertEquals("inside the box's left edge", android.graphics.Color.WHITE, inside)
        val below = image.getPixel(box.center.x.roundToInt(), box.bottom.roundToInt() + 6)
        assertTrue(
            "a drop shadow below the box: #${Integer.toHexString(below)}",
            android.graphics.Color.red(below) < 250,
        )
    }
}
