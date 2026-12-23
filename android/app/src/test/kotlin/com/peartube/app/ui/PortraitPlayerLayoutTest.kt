package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Insets
import android.view.DisplayCutout
import android.view.View
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import com.peartube.app.ActiveExternalPlayback
import com.peartube.app.ActiveVideo
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.VideoDisplayMode
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter
import java.io.File

/**
 * The portrait video page of a paused external video on narrow phones with a camera hole. The picture is a small
 * 16:9 box, so its three rows of controls have little room: the top icons, the transport and the time row must
 * never share it, and every action below the picture must show whole. Only the JNI boundary and the offline worker
 * are shadowed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w360dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, PortraitPlayerLayoutTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PortraitPlayerLayoutTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val host = PlayerHost(activity)
    private val model = AppModel(activity.application)
    private val video = ActiveVideo(
        Entry(
            "test", "video", "Sample feature review: scenes, notes and details you may have missed", 0L, "", false,
            streamUrl = "", sourceKind = "external",
        ),
    )
    private val external = ActiveExternalPlayback(
        token = "sample", id = "sample", title = video.entry.title, canSaveToPearTube = true,
        discoverUrl = "https://example.invalid/watch/sample", discoverSource = "sample", discoverCreatorName = "Sample channel",
    )

    /** A paused film over an hour long: the widest clock, with every optional control (subtitles, audio, chapters). */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            const val POSITION = 1_320_000L
            const val DURATION = 4_508_000L
            const val CLOCK = "22:00 / 1:15:08"

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false) = 1L
            @JvmStatic @Implementation fun close(handle: Long) {}
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) {}
            @JvmStatic @Implementation fun selectAudio(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun selectSubtitle(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) {}
            // Leave aspect unknown: Robolectric's SurfaceHolder has no decoded frame for PixelCopy.
            @JvmStatic @Implementation fun state(handle: Long) = """{
                "positionMs":$POSITION,"durationMs":$DURATION,"playing":false,"buffering":false,"ended":false,
                "videoWidth":1920,"audio":3,"subtitle":-1,
                "tracks":[{"kind":"video","stream":0,"codec":"vp9"},
                          {"kind":"audio","stream":3,"title":"Main","codec":"aac"},
                          {"kind":"subtitle","stream":8,"title":"English","codec":"srt"}],
                "chapters":[{"title":"Opening","startMs":0,"endMs":2000000},
                            {"title":"Second part","startMs":2000000,"endMs":$DURATION}]
            }"""
        }
    }

    @After fun dispose() {
        controller.pause().stop().destroy()
        host.destroy()
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private val window get() = activity.window.decorView
    private val Int.dp get() = this * activity.resources.displayMetrics.density

    /** Opens the page with text at [fontScale] of its size, under a camera hole that takes 56 dp of the top. */
    private fun show(fontScale: Float = 1f) {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
        activity.actionBar?.hide()
        model.activeExternalPlayback.value = external
        model.activeVideo.value = video
        model.videoMode.value = VideoDisplayMode.Fullscreen
        activity.setContent {
            val mode = model.videoMode.collectAsState().value
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, fontScale)) {
                PearTubeTheme {
                    if (mode != VideoDisplayMode.Closed) VideoSessionHost(model, host, video.entry, playbackId = video.playbackId, mode = mode)
                }
            }
        }
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.videoDurationMs.value == Player.DURATION
        }
        // The page hides the status bar; the window still reports the camera hole at the top, as on a phone.
        rule.runOnIdle {
            val root = window.parent
            val middle = window.width / 2
            val hole = DisplayCutout(Insets.of(0, 56.dp.toInt(), 0, 0), null, android.graphics.Rect(middle - 40, 20, middle + 40, 80), null, null)
            val attachInfo = ReflectionHelpers.getField<Any>(root, "mAttachInfo")
            for (cutout in listOf(ReflectionHelpers.getField<Any>(root, "mPendingDisplayCutout"), ReflectionHelpers.getField<Any>(attachInfo, "mDisplayCutout"))) {
                ReflectionHelpers.callInstanceMethod<Any>(cutout, "set", ClassParameter.from(DisplayCutout::class.java, hole))
            }
            ReflectionHelpers.callInstanceMethod<Any>(root, "dispatchApplyInsets", ClassParameter.from(View::class.java, window))
        }
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/portrait-player").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun icon(label: String) = rule.onNode(hasContentDescription(label)).fetchSemanticsNode().boundsInRoot
    private fun action(label: String) = rule.onNode(hasText(label) and hasClickAction()).fetchSemanticsNode().boundsInRoot

    private fun textLayout(label: String): TextLayoutResult {
        val layouts = mutableListOf<TextLayoutResult>()
        rule.onNode(hasText(label), useUnmergedTree = true).fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
        return layouts.single()
    }

    /** The laid-out size of each transport badge ("10" on the replay and forward buttons). */
    private fun badgeSizes(): List<Pair<Int, Int>> =
        rule.onAllNodes(hasText("10"), useUnmergedTree = true).fetchSemanticsNodes().map { node ->
            val layouts = mutableListOf<TextLayoutResult>()
            node.config[SemanticsActions.GetTextLayoutResult].action!!(layouts)
            layouts.single().size.let { it.width to it.height }
        }

    /** How the text [label] fails to fit its box (it ends in an ellipsis or is cut), or null when it shows whole. */
    private fun cut(label: String): String? {
        val layout = textLayout(label)
        val text = layout.multiParagraph
        // A one-line Text reports the width that it could take, not the width of its words: measure the lines.
        val widest = (0 until text.lineCount).maxOf(text::getLineWidth)
        if (!text.didExceedMaxLines && widest <= layout.size.width) return null
        return "a ${layout.size} box for text $widest px wide, past its last line: ${text.didExceedMaxLines}"
    }

    private fun box(controls: Map<String, Rect>) = Rect(
        controls.values.minOf { it.left }, controls.values.minOf { it.top },
        controls.values.maxOf { it.right }, controls.values.maxOf { it.bottom },
    )

    private fun assertNoneOverlap(controls: Map<String, Rect>) {
        val all = controls.entries.toList()
        for (i in all.indices) for (j in i + 1 until all.size) {
            val (a, b) = all[i] to all[j]
            assertFalse("${a.key} ${a.value} must not overlap ${b.key} ${b.value}", a.value.overlaps(b.value))
        }
    }

    private fun assertControlsKeepApart(name: String, fontScale: Float = 1f) {
        show(fontScale)
        capture(name)
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot

        val buttons = listOf("Make small. Keeps playing", "Subtitles", "Audio", "Play on a TV", "Video settings")
        val top = buttons.associateWith(::icon)
        val transport = listOf("Back 10 seconds", "Play", "Forward 10 seconds").associateWith(::icon)
        val bottom = mapOf(
            "the clock" to rule.onNode(hasText(Player.CLOCK)).fetchSemanticsNode().boundsInRoot,
            "Chapters" to action("Chapters"),
            "Full screen" to icon("Full screen"),
            "Seek" to icon("Seek"),
        )

        // No row of controls takes room from another one, and a strip of the picture shows between them.
        val (topBar, middle, bottomBar) = listOf(top, transport, bottom).map(::box)
        assertFalse("The top icons $topBar must not overlap the transport $middle", topBar.overlaps(middle))
        assertFalse("The transport $middle must not overlap the time row $bottomBar", middle.overlaps(bottomBar))
        assertFalse("The top icons $topBar must not overlap the time row $bottomBar", topBar.overlaps(bottomBar))
        assertTrue(
            "The rows of controls must keep 8 dp apart, got $topBar, $middle, $bottomBar",
            middle.top - topBar.bottom >= 8.dp && bottomBar.top - middle.bottom >= 8.dp,
        )

        val controls = top + transport + bottom
        assertNoneOverlap(controls)
        for ((label, bounds) in controls) {
            assertTrue(
                "$label must show whole in the picture $picture, got $bounds",
                bounds.left >= picture.left && bounds.top >= picture.top && bounds.right <= picture.right && bounds.bottom <= picture.bottom,
            )
        }
        for ((label, bounds) in top + transport + bottom.filterKeys { it == "Full screen" }) {
            assertTrue("$label must be a 44 dp touch target, got $bounds", bounds.width >= 44.dp && bounds.height >= 44.dp)
        }
        assertNull("The clock must show whole", cut(Player.CLOCK))

        // Below the picture: every action shows whole, with its whole label, and none covers another.
        val actions = listOf("Save to PearTube", "Cast", "Share").associateWith(::action)
        assertNoneOverlap(actions)
        for ((label, bounds) in actions) {
            assertTrue(
                "$label must show whole below the picture, got $bounds in a window ${window.width} px wide",
                bounds.left >= 0f && bounds.right <= window.width && bounds.top >= picture.bottom,
            )
            assertNull("$label must show its whole label", cut(label))
        }
    }

    @Test fun controlsKeepApartOnA360DpPhone() = assertControlsKeepApart("w360")

    @Test
    @Config(qualifiers = "w390dp-h844dp-xhdpi")
    fun controlsKeepApartOnA390DpPhone() = assertControlsKeepApart("w390")

    @Test
    @Config(qualifiers = "w412dp-h915dp-xhdpi")
    fun controlsKeepApartOnA412DpPhone() = assertControlsKeepApart("w412")

    @Test fun controlsKeepApartWithLargeText() = assertControlsKeepApart("w360-large-text", fontScale = 1.3f)

    // The largest text of the system settings. The clock and Chapters take the row; Full screen keeps its place.
    @Test fun controlsKeepApartWithTheLargestText() = assertControlsKeepApart("w360-largest-text", fontScale = 2f)

    // The number is part of the replay arrow, not a label: larger system text must not grow it out of its button.
    @Test fun badgeKeepsItsSizeWithTheLargestText() {
        show(1f)
        val normal = badgeSizes()
        show(2f)
        val largest = badgeSizes()
        assertEquals("both transport buttons show the 10 second badge", 2, normal.size)
        assertEquals("the 10 second badge must keep its size at 2x text, got $largest at 2x and $normal at 1x", normal, largest)
    }

    // The narrow bottom row keeps the clock and Full screen whole, so Chapters must end in an ellipsis, not be cut.
    @Test fun chaptersLabelEndsInAnEllipsisWithTheLargestText() {
        show(2f)
        val layout = textLayout("Chapters")
        assertTrue(
            "The Chapters label must be ellipsized at 2x text, not cut: a ${layout.size} box, past its last line: ${layout.multiParagraph.didExceedMaxLines}",
            layout.isLineEllipsized(0),
        )
    }

    // The title and metadata read as one block, closer to each other than to the actions below.
    @Test fun titleAndMetadataSitCloserTogetherThanTheActionsBelow() {
        show()
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot
        val title = rule.onAllNodes(hasText(video.entry.title), useUnmergedTree = true).fetchSemanticsNodes()
            .map { it.boundsInRoot }.single { it.top >= picture.bottom }
        val metadata = rule.onNode(hasText("Sample channel · 1:15:08"), useUnmergedTree = true).fetchSemanticsNode().boundsInRoot
        val actionsTop = listOf("Save to PearTube", "Cast", "Share").map(::action).minOf { it.top }
        val titleToMetadata = metadata.top - title.bottom
        val metadataToActions = actionsTop - metadata.bottom
        // The buttons' minimum touch target adds 2 dp above their clickable bounds, so the base's two equal 10 dp
        // gaps measure 20 px and 24 px at xhdpi: an 8 dp separation passes the 4 dp inner gap and fails the base.
        assertTrue(
            "Title to metadata ($titleToMetadata px) must be at least 8 dp closer than metadata to actions ($metadataToActions px)",
            metadataToActions - titleToMetadata >= 8.dp,
        )
    }
}
