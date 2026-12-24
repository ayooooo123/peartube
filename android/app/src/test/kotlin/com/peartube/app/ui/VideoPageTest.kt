package com.peartube.app.ui

import android.app.Application
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Insets
import android.graphics.Rect
import android.provider.Settings
import android.view.DisplayCutout
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import com.peartube.app.ActiveExternalPlayback
import com.peartube.app.ActiveVideo
import com.peartube.app.AppModel
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.Room
import com.peartube.app.SourceSpec
import com.peartube.app.VideoQualityOption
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
import org.junit.Assert.assertSame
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
import org.robolectric.shadows.ShadowSystemClock
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter
import java.io.File
import java.time.Duration
import kotlin.math.abs

/** A synthetic paused video. Only the JNI boundary and the offline worker are shadowed. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class, VideoPageTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class VideoPageTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val host = PlayerHost(activity)
    private val model = AppModel(activity.application)
    private val video = ActiveVideo(Entry("test", "video", "Sample film", 0L, "", false, streamUrl = "", sourceKind = "external"))

    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            var audio = 5
            var subtitle = -1
            var position = 5_000L
            var background = false
            var waitingForPeers = false
            var opens = 0
            var closes = 0
            var seeks = 0

            @JvmStatic @Implementation fun __staticinitialize__() {}
            // The proof also exercises the old five-argument call.
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false): Long {
                waitingForPeers = isBitTorrent
                opens++
                return 1L
            }
            @JvmStatic @Implementation fun close(handle: Long) { closes++ }
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) { background = enabled }
            @JvmStatic @Implementation fun selectAudio(handle: Long, stream: Int) { audio = stream }
            @JvmStatic @Implementation fun selectSubtitle(handle: Long, stream: Int) { subtitle = stream }
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) {
                seeks++
                position = ms
            }
            // Leave aspect unknown: Robolectric's SurfaceHolder has no decoded frame for PixelCopy.
            @JvmStatic @Implementation fun state(handle: Long) = if (position == 0L) {
                """{"positionMs":0,"playing":false,"buffering":true,"ended":false,"tracks":[]}"""
            } else """{
                "positionMs":$position,"durationMs":120000,"playing":false,"buffering":false,"ended":false,
                "videoWidth":1280,"audio":$audio,"subtitle":$subtitle,
                "tracks":[{"kind":"audio","stream":3,"title":"Main","codec":"aac"},
                          {"kind":"audio","stream":5,"title":"Commentary","codec":"aac"},
                          {"kind":"subtitle","stream":8,"title":"English","codec":"srt"}],
                "chapters":[{"title":"Opening","startMs":0,"endMs":60000},
                            {"title":"Second part","startMs":60000,"endMs":120000}]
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

    private fun show(current: ActiveVideo = video, library: List<Entry> = emptyList(), buffering: Boolean = false) {
        activity.actionBar?.hide()
        Player.audio = 5
        Player.subtitle = -1
        Player.position = if (buffering) 0L else 5_000L
        Player.background = false
        Player.opens = 0
        Player.closes = 0
        Player.seeks = 0
        model.activeVideo.value = current
        model.videoMode.value = VideoDisplayMode.Fullscreen
        if (library.isNotEmpty()) {
            ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline catalog") }
            model.onboardingCompleted.value = true
            model.settings.value = model.settings.value.copy(sources = listOf(SourceSpec("catalog", alias = "Sample channel")))
            model.entries.value = library
            model.currentRoom.value = Room.Watch
            model.selectRoomTab(Room.Watch, 1)
            activity.setContent { App(model, host) }
        } else {
            activity.setContent {
                val mode = model.videoMode.collectAsState().value
                if (mode != VideoDisplayMode.Closed) VideoSessionHost(model, host, current.entry, playbackId = current.playbackId, mode = mode)
            }
        }
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            if (buffering) model.videoBuffering.value else model.videoDurationMs.value == 120_000L
        }
        rule.waitForIdle()
    }

    private fun capture(name: String) {
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/video-page").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private fun back() {
        rule.runOnIdle { activity.onBackPressedDispatcher.onBackPressed() }
        rule.waitForIdle()
    }

    private fun icon(label: String) = rule.onNode(hasContentDescription(label))
    private fun action(label: String) = rule.onNode(hasText(label) and hasClickAction())
    private fun samplePlayer() {
        rule.mainClock.advanceTimeBy(300)
        rule.waitForIdle()
    }

    @Test fun externalTorrentOpensWithPeerWaitWithoutAnActiveProviderSession() {
        show(ActiveVideo(video.entry.copy(source = "BitTorrent")))
        assertTrue(Player.waitingForPeers)
    }

    @Test fun torrentFirstFrameAfterTwoMinutesKeepsTheSamePlayback() {
        val torrent = video.entry.copy(source = "bittorrent")
        model.activeExternalPlayback.value = ActiveExternalPlayback("", torrent.id, torrent.title, provider = torrent.source)
        show(ActiveVideo(torrent, playbackId = 42L), buffering = true)
        ShadowSystemClock.advanceBy(Duration.ofMinutes(2))
        samplePlayer()
        rule.onNode(hasText("Connecting to BitTorrent peers…")).assertExists()
        assertEquals(42L, model.activeVideo.value?.playbackId)
        Player.position = 1_000L
        samplePlayer()
        assertTrue(model.playStarted)
        assertEquals(42L, model.activeVideo.value?.playbackId)
    }

    @Test fun pickerBackReturnsToSettingsAndOffDisablesTheSelectedStream() {
        show()
        icon("Video settings").performClick()
        capture("settings")
        action("Subtitles").performClick()
        capture("subtitles")
        action("Off").assertIsSelected()
        action("English · SRT").performClick()
        assertEquals(8, Player.subtitle)
        samplePlayer()
        icon("Subtitles").performClick()
        action("English · SRT").assertIsSelected()
        back()
        action("Audio").performClick()
        capture("audio")
        action("Commentary · AAC").assertIsSelected()
        action("Main · AAC").performClick()
        assertEquals(3, Player.audio)
        icon("Subtitles").performClick()
        action("Off").performClick()
        assertEquals(-1, Player.subtitle)
        icon("Audio").performClick()
        icon("Back to video settings").performClick()
        action("Video details").performScrollTo().performClick()
        rule.onNode(hasText("Decoder")).assertExists()
        back()
        assertEquals(VideoDisplayMode.Fullscreen, model.videoMode.value)
    }

    @Test fun chapterSelectionSeeksAndSoundOnlyKeepsTheSession() {
        show()
        action("Chapters").performClick()
        capture("chapters")
        action("2 Second part").performClick()
        assertEquals(60_000L, Player.position)
        icon("Audio").performClick()
        action("Play as sound only").performClick()
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.BackgroundAudio, model.videoMode.value)
        assertTrue(Player.background)
        assertEquals(video, model.activeVideo.value)
    }

    @Test
    @Config(qualifiers = "w844dp-h390dp-land-xhdpi")
    fun landscapeQuickChipsOpenAtTheSideAndSelectionReturnsToPlayback() {
        show()
        capture("landscape")
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot
        assertTrue(picture.width >= activity.window.decorView.width * .95f)
        assertTrue(picture.height >= activity.window.decorView.height * .95f)
        action("Chapters").assertExists()
        action("Audio").assertExists()
        action("Subtitles").performClick()
        capture("side-picker")
        val track = action("English · SRT")
        assertTrue(track.fetchSemanticsNode().boundsInRoot.left > picture.center.x)
        track.performClick()
        samplePlayer()
        assertEquals(8, Player.subtitle)
        action("Subtitles").assertExists()
        icon("Video settings").performClick()
        action("Subtitles").assertExists()
        icon("Close").performClick()
        action("Audio").assertExists()
    }

    @Test fun qualitySwitchKeepsThePlayheadAndDoesNotAssumeTheFirstVariantIsPlaying() {
        val alternate = video.entry.copy(key = "other")
        model.activeExternalPlayback.value = ActiveExternalPlayback(
            token = "", id = video.entry.id, title = video.entry.title, selectedQualityId = "720p",
            qualityVariants = listOf(VideoQualityOption("480p") to alternate, VideoQualityOption("720p") to video.entry),
        )
        show()
        icon("Video settings").performClick()
        action("Quality").performClick()
        action("720p").assertIsSelected()
        action("480p").performClick()
        assertEquals("480p", model.activeExternalPlayback.value?.selectedQualityId)
        assertEquals(alternate, model.activeVideo.value?.entry)
        assertEquals(5_000L, model.activeVideo.value?.startPositionMs)
    }

    private val film = video.entry.copy(
        key = "sample", id = "imdb:tt0000200", source = "catalog", sourceKind = "channel",
        streamUrl = "https://example.invalid/video", size = 1048576L,
    )

    @Test fun versionSwitchRetainsPositionAndPrivateFilesHaveNoShareAction() {
        val alternate = film.copy(key = "alternate", size = 2097152L)
        val current = film.copy(isPrivate = true, magnetUrl = "magnet:?dn=sample")
        show(ActiveVideo(current), listOf(current, alternate))
        action("Share").assertDoesNotExist()
        action("My list").assertExists()
        action("Download").assertExists()
        icon("Video settings").performClick()
        action("Version").performClick()
        action("1.0 MB · Stream").assertIsSelected()
        action("2.0 MB · Stream").performClick()
        assertEquals(alternate, model.activeVideo.value?.entry)
        assertEquals(5_000L, model.activeVideo.value?.startPositionMs)
    }

    @Test fun portraitHasDetailsAndBackKeepsTheSessionInTheMiniPlayer() {
        val current = ActiveVideo(film)
        show(current, listOf(film))
        // The offline worker reports a startup error. Let the real app dismiss its notice before recording the UI.
        rule.mainClock.advanceTimeBy(ERROR_BANNER_AUTO_DISMISS_MS + 500L)
        capture("portrait")
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot
        assertTrue("The portrait picture must be 16:9 above the details, got $picture", abs(picture.height - picture.width * 9 / 16) <= 1f)
        assertTrue(rule.onNode(hasText(video.entry.title)).fetchSemanticsNode().boundsInRoot.top >= picture.bottom)
        val down = icon("Make small. Keeps playing").fetchSemanticsNode().boundsInRoot
        icon("Full screen").performClick()
        rule.waitForIdle()
        assertEquals(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE, activity.requestedOrientation)
        back()
        assertEquals(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT, activity.requestedOrientation)
        assertEquals(down, icon("Make small. Keeps playing").fetchSemanticsNode().boundsInRoot)
        back()
        assertEquals(VideoDisplayMode.Mini, model.videoMode.value)
        assertEquals(current, model.activeVideo.value)
        rule.onNode(hasText("My list")).assertExists()
        capture("mini")
        rule.onNode(hasContentDescription("Expand video")).performClick()
        assertEquals(VideoDisplayMode.Fullscreen, model.videoMode.value)
        rule.onNode(hasContentDescription("Make small. Keeps playing")).performClick()
        rule.onNode(hasContentDescription("Close video")).performClick()
        assertEquals(VideoDisplayMode.Closed, model.videoMode.value)
    }

    private fun surfaces(): List<SurfaceView> {
        val found = mutableListOf<SurfaceView>()
        fun walk(view: View) {
            if (view is SurfaceView) found += view
            if (view is ViewGroup) for (i in 0 until view.childCount) walk(view.getChildAt(i))
        }
        rule.runOnUiThread { walk(activity.findViewById(android.R.id.content)) }
        return found
    }

    /** Where PlayerHost holds the picture: left, top, width and height in the content view. */
    private fun pictureBox(): List<Int> {
        val box = surfaces().first().parent as View
        return rule.runOnUiThread<List<Int>> {
            listOf(box.translationX.toInt(), box.translationY.toInt(), box.layoutParams.width, box.layoutParams.height)
        }
    }

    /** The picture's box on each of the next [frames] frames. */
    private fun pictureBoxes(frames: Int): List<List<Int>> = List(frames) {
        rule.mainClock.advanceTimeByFrame()
        pictureBox()
    }

    private fun List<Int>.isBetween(full: List<Int>, mini: List<Int>) =
        this[1] > full[1] && this[1] < mini[1] && this[2] < full[2] && this[2] > mini[2]

    @Test fun expandAndCollapseKeepOneSurfaceAndOnePlayback() {
        show(ActiveVideo(film), listOf(film))
        val before = surfaces()
        back()
        assertEquals(VideoDisplayMode.Mini, model.videoMode.value)
        icon("Expand video").performClick()
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.Fullscreen, model.videoMode.value)
        icon("Make small. Keeps playing").performClick()
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.Mini, model.videoMode.value)
        val after = surfaces()
        assertEquals("The player's views must not be made again", before.size, after.size)
        before.zip(after).forEach { (was, now) -> assertSame("The same surface view must stay attached", was, now) }
        assertTrue(after.all { it.isAttachedToWindow })
        assertEquals("The player must open once", 1, Player.opens)
        assertEquals("The player must stay open", 0, Player.closes)
        assertEquals("Nothing may seek", 0, Player.seeks)
        assertEquals(5_000L, model.videoPositionMs.value)
    }

    @Test fun backCarriesThePictureToTheMiniPlayerAndExpandCarriesItBack() {
        show(ActiveVideo(film), listOf(film))
        val full = pictureBox()
        rule.mainClock.autoAdvance = false
        rule.runOnUiThread { activity.onBackPressedDispatcher.onBackPressed() }
        val down = pictureBoxes(90)
        rule.mainClock.autoAdvance = true
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.Mini, model.videoMode.value)
        val mini = pictureBox()
        assertTrue("The mini player is smaller and lower than the page's picture, got $mini after $full", mini[2] < full[2] && mini[1] > full[1])
        assertTrue(
            "The picture must travel from the page to the mini player, got ${down.distinct()}",
            down.count { it.isBetween(full, mini) } >= 5,
        )
        // The box's edges sit on even pixels, so its width may differ by one step from frame to frame.
        assertTrue("The picture must only shrink on the way down, got ${down.distinct()}", down.zipWithNext().all { (a, b) -> b[2] <= a[2] + 2 })
        assertEquals("The picture must come to rest in the mini player", mini, down.last())

        rule.mainClock.autoAdvance = false
        icon("Expand video").performClick()
        val up = pictureBoxes(90)
        rule.mainClock.autoAdvance = true
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.Fullscreen, model.videoMode.value)
        assertTrue("The picture must travel back to the page, got ${up.distinct()}", up.count { it.isBetween(full, mini) } >= 5)
        assertEquals("The picture must come to rest on the page", full, pictureBox())
        assertEquals(1, Player.opens)
        assertEquals(0, Player.closes)
    }

    @Test fun aDragDownHoldsThePictureUntilTheReleaseDecides() {
        show(ActiveVideo(film), listOf(film))
        val full = pictureBox()
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true))
        // A slow 150 dp: more than a slip, less than the share of the way that makes the player small.
        picture.performTouchInput {
            down(Offset(width * 0.12f, height * 0.5f))
            repeat(30) { moveBy(Offset(0f, 10f)) }
        }
        rule.waitForIdle()
        assertEquals("The finger still holds the picture", VideoDisplayMode.Fullscreen, model.videoMode.value)
        val held = pictureBox()
        assertTrue("The picture must follow the finger down, got $held from $full", held[1] > full[1] && held[2] < full[2])
        picture.performTouchInput { up() }
        rule.waitForIdle()
        assertEquals("A short slow drag returns to the page", VideoDisplayMode.Fullscreen, model.videoMode.value)
        assertEquals(full, pictureBox())

        picture.performTouchInput {
            down(Offset(width * 0.12f, height * 0.5f))
            repeat(60) { moveBy(Offset(0f, 10f)) }
        }
        rule.waitForIdle()
        assertEquals("Nothing settles under the finger", VideoDisplayMode.Fullscreen, model.videoMode.value)
        picture.performTouchInput { up() }
        rule.waitForIdle()
        assertEquals("A long drag makes the player small", VideoDisplayMode.Mini, model.videoMode.value)
        assertTrue(pictureBox()[2] < held[2])
        assertEquals(1, Player.opens)
        assertEquals(0, Player.closes)
        assertEquals(0, Player.seeks)
    }

    @Test fun removeAnimationsSwitchesWithoutTheTravel() {
        Settings.Global.putFloat(activity.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 0f)
        show(ActiveVideo(film), listOf(film))
        val full = pictureBox()
        rule.mainClock.autoAdvance = false
        rule.runOnUiThread { activity.onBackPressedDispatcher.onBackPressed() }
        val down = pictureBoxes(30)
        rule.mainClock.autoAdvance = true
        rule.waitForIdle()
        assertEquals(VideoDisplayMode.Mini, model.videoMode.value)
        val mini = pictureBox()
        assertTrue("With animations removed the picture must not travel, got ${down.distinct()}", down.none { it.isBetween(full, mini) })
    }

    @Test fun portraitActionsShowWholeOnANarrowPhone() {
        val current = film.copy(magnetUrl = "magnet:?dn=sample")
        show(ActiveVideo(current), listOf(current))
        val width = activity.window.decorView.width
        for (label in listOf("My list", "Download", "Cast", "Share")) {
            val button = action(label).fetchSemanticsNode()
            val left = button.positionInRoot.x
            assertTrue("$label must show whole, got x=$left width=${button.size.width} of $width", left >= 0f && left + button.size.width <= width)
        }
    }

    @Test fun portraitPictureStartsBelowTheCameraHole() {
        show()
        // The page hides the status bar; the window still reports the camera hole at the top, as on a phone.
        val top = 96
        rule.runOnIdle {
            val window = activity.window.decorView.parent
            val hole = DisplayCutout(Insets.of(0, top, 0, 0), null, Rect(350, 20, 430, 80), null, null)
            val attachInfo = ReflectionHelpers.getField<Any>(window, "mAttachInfo")
            for (cutout in listOf(ReflectionHelpers.getField<Any>(window, "mPendingDisplayCutout"), ReflectionHelpers.getField<Any>(attachInfo, "mDisplayCutout"))) {
                ReflectionHelpers.callInstanceMethod<Any>(cutout, "set", ClassParameter.from(DisplayCutout::class.java, hole))
            }
            ReflectionHelpers.callInstanceMethod<Any>(window, "dispatchApplyInsets", ClassParameter.from(View::class.java, activity.window.decorView))
        }
        rule.waitForIdle()
        val picture = rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot
        assertEquals("The portrait picture must start below the camera hole, got $picture", top.toFloat(), picture.top, 1f)
        assertTrue(abs(picture.height - picture.width * 9 / 16) <= 1f)
        // The controls take the picture's top, not a second hole's worth of room below it.
        assertTrue(icon("Make small. Keeps playing").fetchSemanticsNode().boundsInRoot.top - picture.top < top)
        // Each row of controls keeps its own band: the top icons, the play row and the time row never overlap.
        val down = icon("Make small. Keeps playing").fetchSemanticsNode().boundsInRoot
        val play = icon("Play").fetchSemanticsNode().boundsInRoot
        val full = icon("Full screen").fetchSemanticsNode().boundsInRoot
        assertTrue("The controls must not crowd each other, got $down, $play, $full", down.bottom <= play.top && play.bottom <= full.top)
    }
}
