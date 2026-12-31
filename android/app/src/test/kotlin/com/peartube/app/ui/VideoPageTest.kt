package com.peartube.app.ui

import android.app.Application
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Insets
import android.graphics.Rect
import android.view.DisplayCutout
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.CompositionContext
import androidx.compose.runtime.MonotonicFrameClock
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import com.peartube.app.ActiveExternalPlayback
import com.peartube.app.ActiveVideo
import com.peartube.app.AppModel
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.MediaAction
import com.peartube.app.Room
import com.peartube.app.SourceSpec
import com.peartube.app.VideoControlBridge
import com.peartube.app.VideoQualityOption
import com.peartube.app.VideoQueueItem
import com.peartube.app.VideoQueueState
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.VideoDisplayMode
import com.peartube.app.VideoRecoveryState
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
import kotlin.coroutines.CoroutineContext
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
            @Volatile var error: String? = null
            @Volatile var hasPicture = true
            /** The file has no sound track. */
            @Volatile var silent = false
            @Volatile var stalled = false
            @Volatile var ended = false
            /** Whether a seek after the end plays the film again. In an older player it only moves the clock. */
            @Volatile var playsAgain = true
            @Volatile var opened = 0L
            @Volatile var read = 0L
            @Volatile var reads = 0

            @JvmStatic @Implementation fun __staticinitialize__() {}
            // The proof also exercises the old five-argument call.
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false): Long {
                waitingForPeers = isBitTorrent
                audio = 5 // Each player starts on the file's own track.
                return ++opened
            }
            @JvmStatic @Implementation fun close(handle: Long) {}
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) { background = enabled }
            @JvmStatic @Implementation fun selectAudio(handle: Long, stream: Int) { if (handle == opened) audio = stream }
            @JvmStatic @Implementation fun selectSubtitle(handle: Long, stream: Int) { subtitle = stream }
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) {
                position = ms
                if (playsAgain) ended = false
            }
            // Leave aspect unknown: Robolectric's SurfaceHolder has no decoded frame for PixelCopy.
            @JvmStatic @Implementation fun state(handle: Long): String {
                read = handle
                reads++
                return if (position == 0L && error == null) {
                    """{"positionMs":0,"playing":false,"buffering":true,"ended":false,"tracks":[]}"""
                } else """{
                "positionMs":$position,"durationMs":120000,"playing":false,"buffering":$stalled,"ended":$ended,
                ${if (hasPicture) "\"videoWidth\":1280," else ""}${error?.let { "\"error\":\"$it\"," }.orEmpty()}
                "audio":${if (silent) null else audio},"subtitle":$subtitle,
                "tracks":[{"kind":"audio","stream":3,"title":"Main","codec":"aac"},
                          {"kind":"audio","stream":5,"title":"Commentary","codec":"aac"},
                          {"kind":"subtitle","stream":8,"title":"English","codec":"srt"}],
                "chapters":[{"title":"Opening","startMs":0,"endMs":60000},
                            {"title":"Second part","startMs":60000,"endMs":120000}]
            }"""
            }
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

    private fun show(
        current: ActiveVideo = video, library: List<Entry> = emptyList(), buffering: Boolean = false,
        parent: CompositionContext? = null,
    ) {
        activity.actionBar?.hide()
        Player.audio = 5
        Player.subtitle = -1
        Player.position = if (buffering) 0L else 5_000L
        Player.background = false
        Player.error = null
        Player.hasPicture = true
        Player.silent = false
        Player.stalled = false
        Player.ended = false
        Player.playsAgain = true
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
            activity.setContent(parent) {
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

    /** Whether the UI hides the whole picture. The video lies under the UI, so an open picture is transparent here. */
    private fun covered(picture: androidx.compose.ui.geometry.Rect?): Boolean {
        repeat(4) { samplePlayer() }
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val ui = (0 until content.childCount).map(content::getChildAt).filterIsInstance<ComposeView>().single()
        val image = Bitmap.createBitmap(ui.width, ui.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { ui.draw(Canvas(image)) }
        val area = picture ?: androidx.compose.ui.geometry.Rect(0f, 0f, ui.width.toFloat(), ui.height.toFloat())
        return (0 until 100).all { i ->
            val x = area.left + area.width * (i % 10 + .5f) / 10
            val y = area.top + area.height * (i / 10 + .5f) / 10
            android.graphics.Color.alpha(image.getPixel(x.toInt(), y.toInt())) == 255
        }
    }

    /** The sound goes on after either failure. Only a lost video has no size any more. */
    private fun checkLostVideo(picture: androidx.compose.ui.geometry.Rect?) {
        assertFalse("A shown picture must stay visible", covered(picture))
        model.videoRecovery.value = VideoRecoveryState(exhausted = true)
        Player.error = "no sound"
        assertFalse("A film without sound must keep its picture", covered(picture))
        Player.error = "unsupported video"
        Player.hasPicture = false
        assertTrue("The last picture of a lost video must be hidden", covered(picture))
        Player.position = 60_000L
        assertTrue("A seek must not show it again", covered(picture))
    }

    @Test fun aLostVideoIsHiddenInFullScreen() {
        show()
        checkLostVideo(rule.onNode(hasContentDescription("Video, ", substring = true)).fetchSemanticsNode().boundsInRoot)
    }

    @Test fun aLostVideoIsHiddenInPictureInPicture() {
        show()
        model.videoMode.value = VideoDisplayMode.Pip
        rule.waitForIdle()
        checkLostVideo(null)
    }

    @Test fun aLostVideoIsHiddenInTheMiniPlayer() {
        show()
        model.videoMode.value = VideoDisplayMode.Mini
        samplePlayer()
        checkLostVideo(rule.onNode(hasTestTag("videoMiniPlayer")).fetchSemanticsNode().boundsInRoot)
    }

    @Test fun aRecoveryFromTheStartHidesTheOldPictureInTheMiniPlayer() {
        show()
        model.videoMode.value = VideoDisplayMode.Mini
        samplePlayer()
        val picture = rule.onNode(hasTestTag("videoMiniPlayer")).fetchSemanticsNode().boundsInRoot
        assertFalse("A shown picture must stay visible", covered(picture))
        model.videoRecovery.value = VideoRecoveryState(active = true)
        Player.error = "no sound"
        Player.stalled = true
        Player.position = 0L
        assertTrue("The old picture must be hidden", covered(picture))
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

    /** Shows a file in a new player and waits until the screen reads that player. */
    private fun open(key: String, playbackId: Long) {
        val before = Player.opened
        show(ActiveVideo(video.entry.copy(key = key), playbackId = playbackId))
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            Player.opened > before && Player.read == Player.opened
        }
    }

    @Test fun aFileOpenedAgainPlaysTheAudioTrackThePersonChose() {
        open("harbour", 1L)
        icon("Audio").performClick()
        action("Main · AAC").performClick()
        assertEquals(3, Player.audio)
        samplePlayer()

        open("harbour", 2L)
        assertEquals("The new player must be asked for the chosen track", 3, Player.audio)

        open("river", 3L)
        assertEquals("Another file keeps its own track", 5, Player.audio)
    }

    private fun settle(ms: Long) {
        rule.mainClock.advanceTimeBy(ms)
        rule.waitForIdle()
    }

    /** Plays the first of two films to its end, then picks a chapter while the next film is offered. */
    private fun endThenPickAChapter(playsAgain: Boolean) {
        endWithANextFilm(playsAgain)
        action("2 Second part").performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(60_000L, Player.position)
        settle(8_000)
    }

    private fun queueANextFilm() {
        ReflectionHelpers.getField<MutableStateFlow<VideoQueueState>>(model, "_videoQueue").value = VideoQueueState(
            items = listOf(
                VideoQueueItem(entry = video.entry, title = "Sample film"),
                VideoQueueItem(entry = Entry("test", "next", "Next film", 0L, "", false, streamUrl = ""), title = "Next film"),
            ),
            currentIndex = 0,
        )
    }

    /** Plays the first of two films to its end, with the chapters open. */
    private fun endWithANextFilm(playsAgain: Boolean = true, parent: CompositionContext? = null) {
        show(parent = parent)
        Player.playsAgain = playsAgain
        queueANextFilm()
        action("Chapters").performClick()
        Player.position = 120_000L
        Player.ended = true
        settle(600)
        rule.onNode(hasText("Play Now")).assertExists()
    }

    /** The player refuses the video of the first of two films, and the film ends. */
    private fun refuseTheVideo(silent: Boolean) {
        show()
        queueANextFilm()
        Player.error = "unsupported video"
        Player.hasPicture = false
        Player.silent = silent
        Player.position = 120_000L
        Player.ended = true
        settle(8_000)
    }

    @Test fun aRefusedFilmWithoutSoundStaysWithItsError() {
        refuseTheVideo(silent = true)
        assertEquals("A refused film must not go on to the next one", 0, model.videoQueue.value.currentIndex)
        rule.onNode(hasText("unsupported video")).assertExists()
        action("Close").performSemanticsAction(SemanticsActions.OnClick)
        settle(600)
        assertEquals("Close must keep the last position that played", 5_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test fun stopKeepsTheLastPositionOfARefusedFilm() {
        refuseTheVideo(silent = true)
        val controls = ReflectionHelpers.getField<VideoControlBridge>(model, "videoControlBridge")
        rule.runOnUiThread { controls.stop() }
        settle(600)
        assertEquals("Stop must keep the last position that played", 5_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test fun playOnARefusedFilmDoesNotSaveItsEnd() {
        refuseTheVideo(silent = true)
        model.videoMode.value = VideoDisplayMode.Mini
        settle(600)
        // Close comes before the app reads the player again.
        rule.mainClock.autoAdvance = false
        stepToTheNextRead()
        icon("Play video").performSemanticsAction(SemanticsActions.OnClick)
        icon("Close video").performSemanticsAction(SemanticsActions.OnClick)
        rule.mainClock.autoAdvance = true
        settle(600)
        assertEquals("Play must keep the last position that played", 5_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test fun aRefusedFilmWithSoundGoesOnAtItsEnd() {
        refuseTheVideo(silent = false)
        assertEquals("The end of the sound must go on to the next film", 1, model.videoQueue.value.currentIndex)
    }

    /** Runs the clock until the app reads the player once more. Returns the time that took. */
    private fun stepToTheNextRead(): Int {
        val before = Player.reads
        var ms = 0
        while (Player.reads == before && ms < 300) {
            rule.mainClock.advanceTimeBy(1, ignoreFrameDuration = true)
            ms++
        }
        assertEquals("The app must read the player once", before + 1, Player.reads)
        return ms
    }

    @Test fun aReplayThatOnlyTheEndOfTheCountdownSeesStillEndsAgain() {
        endWithANextFilm()
        rule.mainClock.autoAdvance = false
        val last = rule.onNode(hasText("UP NEXT IN 1s"))
        repeat(500) { if (runCatching { last.assertExists() }.isFailure) rule.mainClock.advanceTimeByFrame() }
        last.assertExists()
        rule.mainClock.advanceTimeBy(800, ignoreFrameDuration = true)
        // The film plays between a sample and the last check of the countdown, and ends before the next sample.
        stepToTheNextRead()
        Player.ended = false
        assertTrue("The countdown must check before the next sample", stepToTheNextRead() < 250)
        Player.ended = true
        assertEquals("The film that plays again must stay", 0, model.videoQueue.value.currentIndex)
        rule.mainClock.autoAdvance = true
        settle(10_000)
        assertEquals("The second end must offer the next film too", 1, model.videoQueue.value.currentIndex)
    }

    @Test fun aSeekAfterTheEndKeepsTheFilmUntilItEndsAgain() {
        endThenPickAChapter(playsAgain = true)
        assertEquals("The film that plays again must stay", 0, model.videoQueue.value.currentIndex)
        rule.onNode(hasText("Play Now")).assertDoesNotExist()

        Player.position = 120_000L
        Player.ended = true
        settle(600)
        rule.onNode(hasText("Play Now")).assertExists()
        settle(8_000)
        assertEquals("The second end must offer the next film too", 1, model.videoQueue.value.currentIndex)
    }

    @Test fun aShortReplayAfterACancelledOfferOffersTheNextFilmAgain() {
        endWithANextFilm()
        rule.onNode(hasText("Cancel") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
        settle(600)
        rule.onNode(hasText("Play Now")).assertDoesNotExist()
        // The clock stands still: the film plays and ends again before the app can take a sample.
        rule.mainClock.autoAdvance = false
        action("2 Second part").performSemanticsAction(SemanticsActions.OnClick)
        assertFalse("The seek must play the film again", Player.ended)
        Player.position = 120_000L
        Player.ended = true
        rule.mainClock.autoAdvance = true
        settle(600)
        rule.onNode(hasText("Play Now")).assertExists("The second end must offer the next film")
        settle(8_000)
        assertEquals(1, model.videoQueue.value.currentIndex)
    }

    /** Gives no frame while [held]: timers run on, but nothing recomposes, as while the app is stopped. */
    private class HeldFrames(private val frames: MonotonicFrameClock) : MonotonicFrameClock {
        val held = MutableStateFlow(false)
        override suspend fun <R> withFrameNanos(onFrame: (Long) -> R): R {
            held.first { !it }
            return frames.withFrameNanos(onFrame)
        }
    }

    // The rule's own recomposer does not follow the activity, so stopping the activity would not hold the frames.
    @Test fun aSecondEndWhileNothingRecomposesOffersTheNextFilmAfterwards() {
        lateinit var ruleContext: CoroutineContext
        activity.setContent { ruleContext = rememberCoroutineScope().coroutineContext }
        rule.waitForIdle()
        val frames = HeldFrames(ruleContext[MonotonicFrameClock]!!)
        val context = ruleContext.minusKey(Job) + frames
        val recomposer = Recomposer(context)
        val scope = CoroutineScope(context + Job())
        scope.launch { recomposer.runRecomposeAndApplyChanges() }
        try {
            endWithANextFilm(parent = recomposer)
            frames.held.value = true
            settle(100)

            model.dispatchVideoMediaAction(MediaAction.SkipBack)
            assertFalse("The seek must play the film again", Player.ended)
            settle(5_500)
            assertEquals("The film that plays again must stay", 0, model.videoQueue.value.currentIndex)
            Player.position = 120_000L
            Player.ended = true
            settle(600)
            rule.onNode(hasText("Play Now")).assertExists("The screen must still show its old frame")
            assertEquals("The first offer must not go on", 0, model.videoQueue.value.currentIndex)

            frames.held.value = false
            settle(600)
            rule.onNode(hasText("Play Now")).assertExists("The second end must offer the next film")
            settle(8_000)
            assertEquals("The second offer must count down", 1, model.videoQueue.value.currentIndex)
        } finally {
            recomposer.cancel()
            scope.cancel()
        }
    }

    @Test fun aFilmThatStaysAtItsEndGoesToTheNextOne() {
        endThenPickAChapter(playsAgain = false)
        assertEquals(1, model.videoQueue.value.currentIndex)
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
