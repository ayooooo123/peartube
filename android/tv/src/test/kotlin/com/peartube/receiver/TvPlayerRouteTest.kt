package com.peartube.receiver

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.SystemClock
import android.view.KeyEvent
import android.view.Surface
import android.view.ViewGroup
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.filterToOne
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performSemanticsAction
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.peartube.app.Entry
import com.peartube.app.Settings
import com.peartube.app.player.NativePlayer
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList

/** Sends remote keys to the real ReceiverActivity. Only the JNI player and the receiver's network are faked. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29, 34],
    application = ReceiverApp::class,
    qualifiers = "w960dp-h540dp-land-tvdpi",
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [TvPlayerRouteTest.ShadowPlayer::class],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class TvPlayerRouteTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val app = ApplicationProvider.getApplicationContext<ReceiverApp>()
    private lateinit var controller: ActivityController<ReceiverActivity>
    private val mini get() = rule.onNodeWithTag("tv.mini")
    private val launcher get() = rule.onNodeWithTag("tv.nowPlaying")
    private val expand get() = rule.onNodeWithTag("tv.mini.expand")
    private fun action(label: String) = rule.onNodeWithContentDescription(label)
    private fun tab(tab: TvTab) = rule.onAllNodes((hasText(tab.label) or hasContentDescription(tab.label)) and hasClickAction())
        .filterToOne(SemanticsMatcher("is in the top bar") { it.boundsInWindow.top < 100f })

    @Before
    fun open() {
        InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
        // From Android 11 the player asks its activity for a display. Robolectric attaches one only on request.
        System.setProperty(ACTIVITY_CONTEXTS, "true")
        ShadowPlayer.reset()
        val quiet: (Boolean) -> Unit = {}
        ReflectionHelpers.setField(ReflectionHelpers.getField<Any>(app, "availability"), "onActiveChanged", quiet)
        Settings(tracker = "a".repeat(64)).save(File(app.noBackupFilesDir, "cast"))
        // Let the playback sampler run without starting the engine.
        ReflectionHelpers.getField<MutableStateFlow<Boolean>>(app.worker, "active").value = true
        app.model.selectTab(TvTab.Library)
        controller = Robolectric.buildActivity(ReceiverActivity::class.java).setup().windowFocusChanged(true)
    }

    @After
    fun close() {
        try {
            controller.pause().stop().destroy()
        } finally {
            System.clearProperty(ACTIVITY_CONTEXTS)
        }
    }

    private fun play(episode: Int? = null, url: String = "http://127.0.0.1:9/never-opened") {
        val sessions = ReflectionHelpers.getField<MutableStateFlow<TvActivePlayback?>>(app.model, "_activePlayback")
        sessions.value = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = "A walk along the coast",
            streamUrl = url,
            external = ActiveExternalPlayback(
                title = "A walk along the coast",
                mediaType = if (episode == null) "movie" else "series",
                season = episode?.let { 1 },
                episode = episode,
            ),
        )
        rule.waitUntil(5_000) { rule.onAllNodesWithContentDescription("Pause").fetchSemanticsNodes().isNotEmpty() }
        // The sampler reads the first position, frame and chapters a few ticks later.
        settle(1_500)
    }

    private fun settle(ms: Long = 500) {
        rule.mainClock.advanceTimeBy(ms)
        rule.waitForIdle()
    }

    private fun press(code: Int) {
        rule.runOnUiThread { controller.get().injectRemoteKey(code) }
        settle()
    }

    /** Up leaves the page for its tab, then the tab for Now playing. */
    private fun goToLauncher() {
        repeat(2) { press(KeyEvent.KEYCODE_DPAD_UP) }
        launcher.assertIsFocused()
    }

    @Test
    fun backMovesOneSessionToTheCornerAndOnlyStopEndsIt() {
        play()
        action("Pause").assertIsDisplayed()
        press(KeyEvent.KEYCODE_BACK)
        action("Pause").assertDoesNotExist()
        mini.assertDoesNotExist()
        press(KeyEvent.KEYCODE_BACK)
        mini.assertIsDisplayed()
        launcher.assertIsDisplayed()

        goToLauncher()
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        expand.assertIsFocused()
        press(KeyEvent.KEYCODE_BACK)
        expand.assertDoesNotExist()
        mini.assertIsDisplayed()

        ShadowPlayer.commands.clear()
        press(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)
        assertEquals(listOf("pause"), ShadowPlayer.commands)
        expand.assertDoesNotExist()
        goToLauncher()
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        mini.assertDoesNotExist()
        action("Play").assertIsDisplayed()
        assertEquals("The corner reopened the video", listOf("pause"), ShadowPlayer.commands)

        press(KeyEvent.KEYCODE_MEDIA_STOP)
        assertEquals(listOf("pause", "close"), ShadowPlayer.commands)
        launcher.assertDoesNotExist()
        rule.onNodeWithText("Movies (0)").assertIsDisplayed()
    }

    @Test
    fun aFilmOpenedAgainPlaysTheAudioTrackThePersonChose() {
        fun track(stream: Int, title: String) =
            JSONObject().put("stream", stream).put("kind", "audio").put("codec", "ac3").put("title", title)
        ShadowPlayer.tracks = JSONArray().put(track(1, "First sound")).put(track(2, "Second sound"))
        fun open(url: String) {
            val before = ShadowPlayer.opened
            play(url = url)
            rule.waitUntil(5_000) {
                rule.waitForIdle()
                ShadowPlayer.opened > before && ShadowPlayer.read == ShadowPlayer.opened
            }
        }

        open("http://127.0.0.1:9/harbour")
        rule.onNode(hasContentDescription("Audio, ", substring = true) and hasClickAction())
            .performSemanticsAction(SemanticsActions.RequestFocus)
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        // The menu is a dialog with its own window, which the remote keys of this test do not reach.
        rule.onNode(hasText("Second sound", substring = true) and hasClickAction())
            .performSemanticsAction(SemanticsActions.OnClick)
        assertEquals(2, ShadowPlayer.audio)
        settle(1_500)

        open("http://127.0.0.1:9/harbour")
        assertEquals("The new player must be asked for the chosen track", 2, ShadowPlayer.audio)

        open("http://127.0.0.1:9/river")
        assertEquals("Another film keeps its own track", 1, ShadowPlayer.audio)
    }

    @Test
    fun backClosesMoreBeforeItHidesTheControls() {
        play()
        press(KeyEvent.KEYCODE_DPAD_RIGHT)
        action("Sources").assertIsFocused()
        press(KeyEvent.KEYCODE_DPAD_RIGHT)
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        action("Skip back 10 seconds").assertIsFocused()
        press(KeyEvent.KEYCODE_BACK)
        action("More controls").assertIsFocused()
        press(KeyEvent.KEYCODE_BACK)
        action("More controls").assertDoesNotExist()
        mini.assertDoesNotExist()
        assertFalse(ShadowPlayer.commands.contains("close"))
    }

    @Test
    fun aMenuHidesTheCornerAndBackReturnsToTheSameVideo() {
        play()
        repeat(2) { press(KeyEvent.KEYCODE_BACK) }
        mini.assertIsDisplayed()
        ShadowPlayer.commands.clear()
        rule.runOnUiThread { app.model.openCastQrOverlay() }
        settle()
        mini.assertDoesNotExist()
        press(KeyEvent.KEYCODE_BACK)
        mini.assertIsDisplayed()
        assertEquals("The menu touched the video", emptyList<String>(), ShadowPlayer.commands)
    }

    @Test
    fun aWideRowSendsTheCornerBelowTheTopBarNotOverIt() {
        play()
        repeat(2) { press(KeyEvent.KEYCODE_BACK) }
        tab(TvTab.Account).performSemanticsAction(SemanticsActions.RequestFocus)
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        val label = "Keep receiver available"
        rule.onNode(hasScrollToIndexAction()).performScrollToNode(hasText(label))
        val row = rule.onNodeWithText(label).performSemanticsAction(SemanticsActions.RequestFocus)
        settle()
        val focused = row.assertIsFocused().fetchSemanticsNode().boundsInWindow
        val picture = mini.assertIsDisplayed().fetchSemanticsNode().boundsInWindow
        val button = launcher.assertIsDisplayed().fetchSemanticsNode().boundsInWindow
        assertFalse("The picture $picture covers the focused row $focused", picture.overlaps(focused))
        assertFalse("The picture $picture covers Now playing $button", picture.overlaps(button))
    }

    @Test
    fun switchingTheReceiverOffGivesUpWakingTheTv() {
        val screen = shadowOf(controller.get())
        app.setKeepReceiverAvailable(true)
        settle()
        assertTrue(screen.showWhenLocked)
        assertTrue(screen.turnScreenOn)
        app.setKeepReceiverAvailable(false)
        settle()
        assertFalse(screen.showWhenLocked)
        assertFalse(screen.turnScreenOn)
    }

    @Test
    fun closeInTheCornerEndsTheVideoAndReturnsToTheTab() {
        play()
        repeat(2) { press(KeyEvent.KEYCODE_BACK) }
        goToLauncher()
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        repeat(2) { press(KeyEvent.KEYCODE_DPAD_RIGHT) }
        rule.onNodeWithTag("tv.mini.close").assertIsFocused()
        ShadowPlayer.commands.clear()
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        assertEquals(listOf("close"), ShadowPlayer.commands)
        mini.assertDoesNotExist()
        launcher.assertDoesNotExist()
        tab(TvTab.Library).assertIsFocused()
    }

    @Test
    fun choosingATabWhileWatchingNeverThrowsFocusToNowPlaying() {
        play()
        repeat(2) { press(KeyEvent.KEYCODE_BACK) }
        // Providers has no place in the bar: it is a tab of the account page.
        for (next in TvTab.entries - TvTab.Providers) {
            tab(next).performSemanticsAction(SemanticsActions.RequestFocus)
            press(KeyEvent.KEYCODE_DPAD_CENTER)
            assertEquals(next, app.model.navState.value.activeTab)
            mini.assertIsDisplayed()
            assertFalse("${next.label} moved focus to Now playing",
                launcher.fetchSemanticsNode().config[SemanticsProperties.Focused])
        }
    }

    @Test
    fun aPhonePauseShowsTheHiddenControlsUntilBack() {
        play()
        press(KeyEvent.KEYCODE_BACK)
        action("Pause").assertDoesNotExist()
        rule.runOnUiThread { requireNotNull(app.model.remoteVideoController).pause() }
        settle()
        action("Play").assertIsDisplayed()
        settle(6_000)
        action("Play").assertIsDisplayed()

        press(KeyEvent.KEYCODE_BACK)
        settle(6_000)
        action("Play").assertDoesNotExist()
        mini.assertDoesNotExist()
        press(KeyEvent.KEYCODE_BACK)
        mini.assertIsDisplayed()
    }

    @Test
    fun hidingTheControlsLeavesTheSkipButtonReadyForOneOk() {
        ShadowPlayer.positionMs = 30_000L
        ShadowPlayer.chapters = JSONArray().put(
            JSONObject().put("title", "Intro").put("startMs", 10_000L).put("endMs", 90_000L),
        )
        play(episode = 2)
        press(KeyEvent.KEYCODE_BACK)
        action("Pause").assertDoesNotExist()
        ShadowPlayer.commands.clear()
        press(KeyEvent.KEYCODE_DPAD_CENTER)
        assertEquals(listOf("seek 90000"), ShadowPlayer.commands)
    }

    /** Whether the UI hides the whole picture. The video lies under the UI, so an open picture is transparent here. */
    private fun covered(): Boolean {
        settle(1_500)
        val content = controller.get().findViewById<ViewGroup>(android.R.id.content)
        val ui = (0 until content.childCount).map(content::getChildAt).filterIsInstance<ComposeView>().single()
        val image = Bitmap.createBitmap(ui.width, ui.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { ui.draw(Canvas(image)) }
        return (0 until 100).all { i ->
            Color.alpha(image.getPixel(ui.width * (2 * (i % 10) + 1) / 20, ui.height * (2 * (i / 10) + 1) / 20)) == 255
        }
    }

    @Test
    fun aLostVideoIsHiddenInFullScreen() {
        ShadowPlayer.videoWidth = 1920
        play()
        assertFalse("A shown picture must stay visible", covered())
        // A recovery that is under way: no second one starts, and no error page covers the film.
        ReflectionHelpers.getField<MutableStateFlow<TvPlaybackRecoveryState>>(app.model, "_playbackRecovery").value =
            TvPlaybackRecoveryState(active = true)
        ShadowPlayer.error = "no sound"
        assertFalse("A film without sound must keep its picture", covered())
        ShadowPlayer.error = "unsupported video"
        ShadowPlayer.videoWidth = null
        assertTrue("The last picture of a lost video must be hidden", covered())
        ShadowPlayer.positionMs = 1_200_000L
        assertTrue("A seek must not show it again", covered())
    }

    private fun queueANextFilm() {
        ReflectionHelpers.getField<MutableStateFlow<TvVideoQueueState>>(app.model, "_videoQueue").value = TvVideoQueueState(
            items = listOf(
                TvVideoQueueItem(kind = TvVideoQueueItemKind.External, title = "A walk along the coast"),
                TvVideoQueueItem(kind = TvVideoQueueItemKind.Local, title = "A walk in the hills"),
            ),
            currentIndex = 0,
        )
    }

    /** Plays the first of two films to its end. The next one has no source, so going on to it only moves the queue. */
    private fun endWithANextFilm() {
        play()
        queueANextFilm()
        end()
    }

    /** The player refuses the video of a film from the library, and the film ends. No second source is tried. */
    private fun refuseTheVideo(silent: Boolean, neverPlayed: Boolean = false) {
        play()
        if (neverPlayed) {
            recovery().value = TvPlaybackRecoveryState(active = true)
            ShadowPlayer.silent = silent
            ShadowPlayer.error = "unsupported video"
            ShadowPlayer.positionMs = 0L
        }
        ReflectionHelpers.getField<MutableStateFlow<TvActivePlayback?>>(app.model, "_activePlayback").value = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = "A walk along the coast",
            streamUrl = "http://127.0.0.1:9/never-opened",
            entry = Entry("coast", "coast", "A walk along the coast", 0L, "", false, streamUrl = ""),
        )
        settle(1_500)
        queueANextFilm()
        recovery().value = TvPlaybackRecoveryState(active = true)
        ShadowPlayer.silent = silent
        ShadowPlayer.error = "unsupported video"
        ShadowPlayer.end()
        settle(9_000)
    }

    private fun recovery() =
        ReflectionHelpers.getField<MutableStateFlow<TvPlaybackRecoveryState>>(app.model, "_playbackRecovery")

    @Test
    fun aRefusedFilmWithoutSoundStaysWithItsError() {
        refuseTheVideo(silent = true)
        assertEquals("A refused film must not go on to the next one", 0, app.model.videoQueue.value.currentIndex)
        val reported = ReflectionHelpers.getField<TvRemoteVideoSnapshot>(app.model, "remoteVideoSnapshot")
        assertEquals("The TV must report the last position that played", 935_000L, reported.positionMs)
        recovery().value = TvPlaybackRecoveryState(exhausted = true)
        settle()
        rule.onNode(hasText("unsupported video")).assertExists()
        rule.onNode(hasText("Close") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
        settle()
        assertEquals("Close must keep the last position that played", 935_000L, app.model.watchHistory.value["coast"]?.positionMs)
    }

    @Test
    fun aRefusedFilmThatNeverPlayedKeepsItsPlaceInTheHistory() {
        ReflectionHelpers.getField<MutableStateFlow<List<TvRecentWatchItem>>>(app.model, "_recentlyWatched").value = listOf(
            TvRecentWatchItem(id = "lib:coast", kind = "library", title = "A walk along the coast", positionMs = 500_000L),
        )
        refuseTheVideo(silent = true, neverPlayed = true)
        recovery().value = TvPlaybackRecoveryState(exhausted = true)
        settle()
        rule.onNode(hasText("Close") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
        settle()
        val place = app.model.recentlyWatched.value.single { it.id == "lib:coast" }.positionMs
        assertEquals("Close must leave the earlier place alone", 500_000L, place)
    }

    @Test
    fun aSeekFromAPhoneDoesNotMoveARefusedFilm() {
        refuseTheVideo(silent = true)
        var reported = 0L
        // One step on the main thread: the phone can ask before the app reads the player again.
        rule.runOnUiThread {
            app.model.remoteVideoController!!.seekTo(3_599_900L)
            reported = ReflectionHelpers.getField<TvRemoteVideoSnapshot>(app.model, "remoteVideoSnapshot").positionMs
        }
        assertEquals("The TV must report the last position that played", 935_000L, reported)
    }

    @Test
    fun aRefusedFilmWithSoundGoesOnAtItsEnd() {
        refuseTheVideo(silent = false)
        assertEquals("The end of the sound must go on to the next film", 1, app.model.videoQueue.value.currentIndex)
    }

    private fun end() {
        ShadowPlayer.end()
        settle(1_500)
        rule.onNode(hasText("Play Now") and hasClickAction()).assertExists()
    }

    @Test
    fun aSeekDuringTheCountdownKeepsTheFilmUntilItEndsAgain() {
        endWithANextFilm()
        press(KeyEvent.KEYCODE_MEDIA_REWIND)
        assertFalse("The key must reach the player", ShadowPlayer.ended)
        ShadowPlayer.positionMs = 1_000_000L
        settle(8_000)
        assertEquals("The film that plays again must stay", 0, app.model.videoQueue.value.currentIndex)
        rule.onNode(hasText("Play Now") and hasClickAction()).assertDoesNotExist()

        end()
        settle(8_000)
        assertEquals("The second end must go on too", 1, app.model.videoQueue.value.currentIndex)
    }

    @Test
    fun aFilmPlayedAgainFromTheQueueGoesOnAtItsSecondEnd() {
        endWithANextFilm()
        rule.onNode(hasText("Up Next") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
        settle(8_000)
        assertEquals("The open queue stops the countdown", 0, app.model.videoQueue.value.currentIndex)
        rule.runOnUiThread { app.model.remoteVideoController!!.seekTo(60_000L) }
        settle(1_500)
        assertFalse(ShadowPlayer.ended)

        ShadowPlayer.end()
        settle(10_000)
        assertEquals("The second end must be seen", 1, app.model.videoQueue.value.currentIndex)
    }

    @Test
    fun aShortReplayAfterTheQueueOpenedOffersTheNextFilmAgain() {
        endWithANextFilm()
        rule.onNode(hasText("Up Next") and hasClickAction()).performSemanticsAction(SemanticsActions.OnClick)
        settle(1_500)
        rule.onNode(hasText("Play Now") and hasClickAction()).assertDoesNotExist()
        // One step on the main thread: the film plays and ends again before the app can take a sample.
        rule.runOnUiThread {
            app.model.remoteVideoController!!.seekTo(3_599_900L)
            assertFalse("The seek must play the film again", ShadowPlayer.ended)
            ShadowPlayer.end()
        }
        settle(1_500)
        rule.onNode(hasText("Play Now") and hasClickAction()).assertExists("The second end must offer the next film")
        settle(8_000)
        assertEquals(1, app.model.videoQueue.value.currentIndex)
    }

    @Test
    fun aFilmThatStaysAtItsEndGoesToTheNextOne() {
        ShadowPlayer.playsAgain = false
        endWithANextFilm()
        press(KeyEvent.KEYCODE_MEDIA_REWIND)
        settle(8_000)
        assertEquals(1, app.model.videoQueue.value.currentIndex)
    }

    @Test
    fun aStoppedFilmIsNotReadAgain() {
        endWithANextFilm()
        rule.mainClock.autoAdvance = false
        // Find the moment of a sample, then stop the film just before the next one, 250 ms later.
        stepToTheNextRead()
        val reads = ShadowPlayer.reads
        step(249)
        assertEquals("The next sample must still be due", reads, ShadowPlayer.reads)
        rule.runOnUiThread { app.model.remoteVideoController!!.stop() }
        assertTrue(ShadowPlayer.commands.contains("close"))
        step(2)
        rule.mainClock.autoAdvance = true
        settle(1_000)
        assertEquals("A closed player must not be read", 0, ShadowPlayer.readsAfterClose)
    }

    @Test
    fun aRewindJustBeforeTheNextFilmKeepsTheFilm() {
        endWithANextFilm()
        waitForTheLastSecond(900)
        hold(KeyEvent.KEYCODE_MEDIA_REWIND, 0)
        assertEquals("The key must still wait for more presses", 0, ShadowPlayer.seeks())
        rule.mainClock.autoAdvance = true
        settle(8_000)
        assertEquals("The film that the viewer rewinds must stay", 0, app.model.videoQueue.value.currentIndex)
        assertEquals("The rewind must reach the player once", 1, ShadowPlayer.seeks())
    }

    @Test
    fun aRewindHeldPastTheEndOfTheCountdownKeepsTheFilm() {
        endWithANextFilm()
        waitForTheLastSecond(600)
        repeat(14) {
            hold(KeyEvent.KEYCODE_MEDIA_REWIND, it)
            step(50)
        }
        rule.mainClock.autoAdvance = true
        settle(8_000)
        assertEquals("The film that the viewer rewinds must stay", 0, app.model.videoQueue.value.currentIndex)
        assertFalse(ShadowPlayer.ended)
    }

    @Test
    fun aRewindThatReachedThePlayerIsNotSentAgain() {
        ShadowPlayer.playsAgain = false
        endWithANextFilm()
        waitForTheLastSecond(400)
        hold(KeyEvent.KEYCODE_MEDIA_REWIND, 0)
        step(320)
        assertEquals("The rewind must reach the player before the countdown ends", 1, ShadowPlayer.seeks())
        rule.mainClock.autoAdvance = true
        settle(8_000)
        assertEquals(1, app.model.videoQueue.value.currentIndex)
        assertEquals(1, ShadowPlayer.seeks())
    }

    @Test
    fun aReplayThatOnlyTheEndOfTheCountdownSeesStillEndsAgain() {
        endWithANextFilm()
        waitForTheLastSecond(700)
        // The film plays between a sample and the last check of the countdown, and ends before the next sample.
        stepToTheNextRead()
        ShadowPlayer.ended = false
        assertTrue("The countdown must check before the next sample", stepToTheNextRead() < 250)
        ShadowPlayer.ended = true
        assertEquals("The film that plays again must stay", 0, app.model.videoQueue.value.currentIndex)
        rule.mainClock.autoAdvance = true
        settle(10_000)
        assertEquals("The second end must go on too", 1, app.model.videoQueue.value.currentIndex)
    }

    /** Runs the clock until the app reads the player once more. Returns the time that took. */
    private fun stepToTheNextRead(): Int {
        val before = ShadowPlayer.reads
        var ms = 0
        while (ShadowPlayer.reads == before && ms < 300) {
            step(1)
            ms++
        }
        assertEquals("The app must read the player once", before + 1, ShadowPlayer.reads)
        return ms
    }

    private fun step(ms: Long) = rule.mainClock.advanceTimeBy(ms, ignoreFrameDuration = true)

    /** Stops the clock [ms] into the last second of the countdown, at most two frames late. */
    private fun waitForTheLastSecond(ms: Long) {
        ShadowPlayer.commands.clear()
        rule.mainClock.autoAdvance = false
        val last = rule.onNodeWithText("Starting in 1s")
        repeat(500) { if (!last.isShown()) rule.mainClock.advanceTimeByFrame() }
        last.assertExists()
        step(ms)
        assertEquals("The countdown must still run", 0, app.model.videoQueue.value.currentIndex)
    }

    private fun SemanticsNodeInteraction.isShown() = runCatching { assertExists() }.isSuccess

    private fun hold(code: Int, repeatCount: Int) = rule.runOnUiThread {
        val now = SystemClock.uptimeMillis()
        controller.get().dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, repeatCount))
    }

    private companion object {
        const val ACTIVITY_CONTEXTS = "robolectric.createActivityContexts"
    }

    /** JNI boundary only: the JVM has no libpeartube. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    class ShadowPlayer {
        companion object {
            val commands = CopyOnWriteArrayList<String>()
            @Volatile var positionMs = 0L
            @Volatile var chapters = JSONArray()
            @Volatile var tracks = JSONArray()
            @Volatile var audio = 1
            @Volatile var error: String? = null
            @Volatile var videoWidth: Int? = null
            /** The file has no sound track. */
            @Volatile var silent = false
            @Volatile var ended = false
            /** Whether a seek after the end plays the film again. In an older player it only moves the clock. */
            @Volatile var playsAgain = true
            @Volatile var opened = 0L
            @Volatile var read = 0L
            @Volatile var reads = 0
            @Volatile var readsAfterClose = 0
            @Volatile private var closed = 0L
            @Volatile private var playing = true
            private var nextId = 0L

            fun reset() {
                commands.clear()
                positionMs = 935_000L
                chapters = JSONArray()
                tracks = JSONArray()
                error = null
                videoWidth = null
                silent = false
                ended = false
                playsAgain = true
                playing = true
                reads = 0
                readsAfterClose = 0
            }

            fun seeks() = commands.count { it.startsWith("seek") }

            fun end() {
                positionMs = 3_600_000L
                ended = true
                playing = false
            }

            @JvmStatic @Implementation
            fun __staticinitialize__() {}

            @JvmStatic @Implementation
            fun openWithOptions(
                url: String, soundfont: String?, audioMode: String?, frameRateMode: String?,
                preferFel12Bit: Boolean, isBitTorrent: Boolean,
            ): Long {
                commands.add("open")
                audio = 1 // Each player starts on the file's own track.
                opened = ++nextId
                return opened
            }

            @JvmStatic @Implementation
            fun selectAudio(handle: Long, stream: Int) {
                if (handle == opened) audio = stream
            }

            @JvmStatic @Implementation
            fun close(handle: Long) {
                commands.add("close")
                closed = handle
            }

            @JvmStatic @Implementation
            fun play(handle: Long) {
                commands.add("play")
                playing = true
            }

            @JvmStatic @Implementation
            fun pause(handle: Long) {
                commands.add("pause")
                playing = false
            }

            @JvmStatic @Implementation
            fun seek(handle: Long, ms: Long) {
                commands.add("seek $ms")
                positionMs = ms
                if (ended && playsAgain) {
                    ended = false
                    playing = true
                }
            }

            @JvmStatic @Implementation
            fun state(handle: Long): String {
                read = handle
                reads++
                if (handle == closed) readsAfterClose++
                return JSONObject()
                    .put("positionMs", positionMs).put("durationMs", 3_600_000L)
                    .put("playing", playing).put("buffering", false).put("ended", ended)
                    .put("tracks", tracks).putOpt("audio", audio.takeUnless { silent }).put("chapters", chapters)
                    .put("presentedFrames", 100L).put("lastPresentedPtsMs", positionMs)
                    .putOpt("error", error).putOpt("videoWidth", videoWidth)
                    .toString()
            }

            @JvmStatic @Implementation
            fun registerSurface(surface: Surface, role: Int): Long = ++nextId

            @JvmStatic @Implementation
            fun surfaceRegistrationError(id: Long): String? = null

            @JvmStatic @Implementation
            fun retireSurface(id: Long, keepReceipt: Boolean): Int = 1

            @JvmStatic @Implementation
            fun surfaceRetirementStatus(id: Long): Int = 1
        }
    }
}
