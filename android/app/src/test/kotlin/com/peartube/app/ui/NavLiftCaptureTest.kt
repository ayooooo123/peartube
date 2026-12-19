package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import android.graphics.Canvas
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.TouchInjectionScope
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasStateDescription
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.ActiveVideo
import com.peartube.app.CastEntryMeta
import com.peartube.app.CastPlaybackState
import com.peartube.app.CastSession
import com.peartube.app.AppModel
import com.peartube.app.BottomCompanion
import com.peartube.app.BottomCompanionTest
import com.peartube.app.MusicQueue
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Entry
import com.peartube.app.ExternalImageCache
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import com.peartube.app.MusicState
import com.peartube.app.TrackItem
import com.peartube.app.VideoControlBridge
import com.peartube.app.VideoDisplayMode
import org.junit.Assert.assertEquals
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * The phone bar's thumb slide drawn and driven end to end: press, slide over Watch and Find, lift; and the one
 * embedded slot for each live session (music, a cast, a video playing as sound only).
 * Each step is saved as a PNG under build/nav-lift/ at the size of the design's nav-lift-*.png (390 x 330 dp at 2x).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h330dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NavLiftCaptureTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private val haptics = mutableListOf<HapticFeedbackType>()
    private val picks = mutableListOf<Int>()
    private val density = 2f

    private val previousStyle = NavbarLabState.style
    private var live by mutableStateOf<BottomCompanion>(BottomCompanion.None)
    private lateinit var model: AppModel

    @After fun dispose() {
        NavbarLabState.style = previousStyle
        if (!::model.isInitialized) return
        model.onCleared()
        // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    /** Right-to-left mirrors the whole bar (Arabic, Hebrew); touches still arrive in screen coordinates. */
    private var direction by mutableStateOf(LayoutDirection.Ltr)

    private fun show(
        stage: BottomCompanion = BottomCompanion.None,
        reducedMotion: Boolean = false,
        layout: LayoutDirection = LayoutDirection.Ltr,
    ) {
        NavbarLabState.style = NavbarStyle.OpticalLoupe
        live = stage
        direction = layout
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        if (reducedMotion) android.provider.Settings.Global.putFloat(
            activity.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 0f,
        )
        File(activity.filesDir, "music-state.json").writeText(MusicQueue.toJson(playingMusic).toString())
        model = AppModel(activity.application)
        model.isVideoPlaying.value = true
        model.videoPositionMs.value = 2_400_000L
        model.videoDurationMs.value = 10_140_000L
        val recorder = object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                haptics += hapticFeedbackType
            }
        }
        activity.setContent {
            var current by remember { mutableStateOf(ISLAND_ROOMS.first().room) }
            CompositionLocalProvider(LocalHapticFeedback provides recorder, LocalLayoutDirection provides direction) {
                Box(Modifier.fillMaxSize().background(Bg)) {
                    Column(Modifier.padding(22.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text("Your artists", color = Ink, fontSize = 22.sp)
                        repeat(3) { Box(Modifier.fillMaxWidth().height(52.dp).clip(CardShape).background(CardBg)) }
                    }
                    PearlOrbNavigator(
                        model, current, false, {}, if (live == BottomCompanion.Music) 80f / 264 else null,
                        false, live, 0,
                        { room ->
                            picks += ISLAND_ROOMS.map { it.room }.indexOf(room)
                            current = room
                        }, {}, {}, {}, {}, {},
                    )
                }
            }
        }
        rule.waitForIdle()
        if (stage == BottomCompanion.None) {
            rooms = ISLAND_ROOMS.map { it.label }.map { label ->
                rule.onNode(tab and hasContentDescription(label))
                    .fetchSemanticsNode().boundsInWindow
            }
        }
    }

    /** The four room tabs at rest, in window coordinates, as the user sees them. */
    private lateinit var rooms: List<Rect>

    private val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

    private fun roomCenter(i: Int): Offset = rooms[i].center

    /** +1 when Find lies right of Home on screen, -1 when the bar is mirrored. */
    private val towardFind get() = if (rooms[3].center.x > rooms[0].center.x) 1f else -1f

    private val suffix get() = if (direction == LayoutDirection.Rtl) "-rtl" else ""

    /** Touches in window coordinates, so a gesture can cross from one part of the bar to another. */
    private fun touch(block: TouchInjectionScope.(toLocal: (Offset) -> Offset) -> Unit) {
        val origin = rule.onRoot().fetchSemanticsNode().boundsInWindow.topLeft
        rule.onRoot().performTouchInput { block { it - origin } }
    }

    private var thumb = Offset.Zero

    private fun press(at: Offset) {
        thumb = at
        touch { local -> down(local(at)) }
    }

    private fun slideTo(target: Offset) {
        val from = thumb
        thumb = target
        touch { local ->
            val steps = (abs(target.x - from.x) / 8f).roundToInt().coerceAtLeast(1)
            for (s in 1..steps) moveTo(local(Offset(from.x + (target.x - from.x) * s / steps, target.y)))
        }
    }

    private fun lift() = touch { up() }

    private fun keyCaps() = rule.onAllNodesWithTag(KEY_CAP, useUnmergedTree = true).fetchSemanticsNodes()

    private fun capture(name: String): Bitmap {
        rule.waitForIdle()
        val window = activity.window.decorView
        val image = Bitmap.createBitmap(window.width, window.height, Bitmap.Config.ARGB_8888)
        rule.runOnIdle { window.draw(Canvas(image)) }
        File("build/nav-lift").apply { mkdirs() }.resolve("$name.png").outputStream().use {
            image.compress(Bitmap.CompressFormat.PNG, 100, it)
        }
        return image
    }

    /** The key cap rises over room [room]: centered on it and clear of the bar (15 dp above it, the room's tab sits 4 dp inside). */
    private fun assertKeyCapOver(room: Int) {
        val caps = keyCaps()
        assertEquals("one key cap", 1, caps.size)
        val cap = caps.single().boundsInWindow
        assertEquals("key cap centered on room $room", roomCenter(room).x, cap.center.x, 2 * density)
        val gap = rooms[room].top - cap.bottom
        assertTrue("key cap clears the room by 18 dp (gap ${gap / density} dp)", gap >= 18 * density)
    }

    @Test fun slideLiftsEachRoomAboveTheThumbAndOpensTheLastOnLift() = slideOverEachRoom(LayoutDirection.Ltr)

    @Test fun rightToLeftSlideLiftsTheRoomUnderTheThumb() = slideOverEachRoom(LayoutDirection.Rtl)

    private fun slideOverEachRoom(layout: LayoutDirection) {
        show(layout = layout)
        press(roomCenter(0))
        capture("lift-press$suffix")
        assertEquals("a press alone lifts nothing", 0, keyCaps().size)

        slideTo(roomCenter(1))
        capture("lift-watch$suffix")
        assertKeyCapOver(1)

        slideTo(roomCenter(3))
        capture("lift-search$suffix")
        assertKeyCapOver(3)

        lift()
        capture("lift-release$suffix")
        assertEquals("the lift opens Find", listOf(3), picks)
        assertEquals("the key cap drops on lift", 0, keyCaps().size)
        val tick = HapticFeedbackType.SegmentTick
        assertEquals(
            "one light tick per new room, one firm tick on lift",
            listOf(tick, tick, tick, tick, HapticFeedbackType.Confirm),
            haptics,
        )
    }

    @Test fun aShortSlideStaysATapAndASlidePastTheEndKeepsFind() = shortSlideAndOvershoot(LayoutDirection.Ltr)

    @Test fun rightToLeftShortSlideStaysATapAndTheOvershootKeepsFind() = shortSlideAndOvershoot(LayoutDirection.Rtl)

    private fun shortSlideAndOvershoot(layout: LayoutDirection) {
        show(layout = layout)
        press(roomCenter(1))
        slideTo(roomCenter(1) + Offset(10 * density * towardFind, 0f))
        assertEquals("10 dp is still a tap", 0, keyCaps().size)
        lift()
        rule.waitForIdle()
        assertEquals("the tap opens Watch", listOf(1), picks)

        haptics.clear()
        press(roomCenter(2))
        val pastFind = if (towardFind > 0) rooms[3].right + 40 * density else rooms[3].left - 40 * density
        slideTo(Offset(pastFind, roomCenter(3).y))
        assertKeyCapOver(3)
        slideTo(roomCenter(3))
        assertKeyCapOver(3)
        lift()
        rule.waitForIdle()
        assertEquals("the slide opens Find", listOf(1, 3), picks)
        val tick = HapticFeedbackType.SegmentTick
        assertEquals("one tick per room, none for wandering inside Find", listOf(tick, tick, HapticFeedbackType.Confirm), haptics)
    }

    @Test fun aTapOpensTheRoomAndNeverLiftsAKeyCap() {
        show()
        press(roomCenter(2))
        assertEquals(0, keyCaps().size)
        lift()
        rule.waitForIdle()
        assertEquals(listOf(2), picks)
        assertEquals(listOf(HapticFeedbackType.Confirm), haptics)
    }

    @Test fun reducedMotionShowsTheKeyCapWholeOnItsFirstFrame() {
        show(reducedMotion = true)
        press(roomCenter(0))
        rule.mainClock.autoAdvance = false
        slideTo(roomCenter(1))
        // Step frame by frame to the first frame that draws the key cap.
        var frames = 0
        while (keyCaps().isEmpty() && frames++ < 10) rule.mainClock.advanceTimeByFrame()
        assertEquals("the slide lifts a key cap", 1, keyCaps().size)
        val image = capture("lift-reduced-motion")
        val cap = keyCaps().single().boundsInWindow
        val pixel = image.getPixel(cap.center.x.roundToInt(), (cap.top + 6 * density).roundToInt())
        assertEquals("key cap face is solid Pearl at once", Pearl.toArgb(), pixel)
    }

    @Test fun aSlideFromAnywhereOnTheFoldedRoomCircleUnfoldsAndLiftsTheRoom() = slideFromFoldedCircle(LayoutDirection.Ltr)

    @Test fun rightToLeftSlideFromTheFoldedRoomCircleLiftsTheRoom() = slideFromFoldedCircle(LayoutDirection.Rtl)

    private fun slideFromFoldedCircle(layout: LayoutDirection) {
        show(layout = layout)
        val sideOfFind = towardFind
        live = stage(music = playingMusic)
        rule.waitForIdle()
        val anchor = rule.onNodeWithTag("nav.anchor").fetchSemanticsNode().boundsInWindow
        assertEquals("the folded room circle is 56 dp", 56f, anchor.width / density, 0.5f)
        rule.onNodeWithText(ISLAND_ROOMS.first().label).assertIsDisplayed()
        capture("lift-folded$suffix")
        // Start 1 dp inside the circle's edge that faces the rooms, not at its center.
        press(Offset(if (sideOfFind > 0) anchor.right - density else anchor.left + density, anchor.center.y))
        val watch = roomCenter(1)
        touch { local -> moveTo(local(Offset(watch.x, anchor.center.y))) }
        capture("lift-folded-watch$suffix")
        assertKeyCapOver(1)
        lift()
        rule.waitForIdle()
        assertEquals(listOf(1), picks)
        // From the circle's edge the slide unfolds the rooms with the thumb already over Watch: one tick, then the lift.
        assertEquals(listOf(HapticFeedbackType.SegmentTick, HapticFeedbackType.Confirm), haptics)
    }

    @Test fun aTapOnTheFoldedRoomCircleUnfoldsTheRoomsInEitherDirection() {
        show()
        for (layout in LayoutDirection.entries) {
            direction = layout
            live = BottomCompanion.None
            rule.waitForIdle()
            live = stage(music = playingMusic)
            rule.waitForIdle()
            rule.onNodeWithTag("nav.anchor").performClick()
            rule.waitForIdle()
            assertEquals("$layout: a tap unfolds the four rooms", 4, rule.onAllNodes(tab).fetchSemanticsNodes().size)
            rule.onNode(tab and hasContentDescription(ISLAND_ROOMS[2].label)).performClick()
            rule.waitForIdle()
            assertEquals("$layout: then a tap picks Listen", listOf(2), picks)
            picks.clear()
        }
    }

    /** The one slot, filled by whichever session the bar's single source of truth picks. */
    @Test fun eachLiveSessionFillsTheOneSlot() {
        show()
        capture("slot-none")
        assertEquals("nothing live: the four rooms", 0, rule.onAllNodesWithTag("nav.anchor").fetchSemanticsNodes().size)

        live = stage(music = playingMusic)
        capture("slot-music")
        rule.onNodeWithText("Karma Police").assertIsDisplayed()
        rule.onNodeWithText("Radiohead").assertIsDisplayed()

        live = stage(p2p = tvCast, music = playingMusic)
        capture("slot-cast")
        rule.onNodeWithText("Dune: Part Two").assertIsDisplayed()
        rule.onNodeWithText("Casting to Living room TV").assertIsDisplayed()

        live = stage(video = film, videoMode = VideoDisplayMode.BackgroundAudio, music = playingMusic.copy(playing = false, pausedForVideo = true))
        capture("slot-sound-only")
        rule.onNodeWithText("Interstellar").assertIsDisplayed()
        rule.onNodeWithText("Background audio").assertIsDisplayed()
        rule.onNodeWithText(ISLAND_ROOMS.first().label).assertIsDisplayed()
    }

    @Test fun theNextVideoWithoutArtShowsItsOwnMonogram() {
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val url = "http://127.0.0.1:8174/posters/first.jpg"
        ExternalImageCache.put(url, Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888).asImageBitmap())
        var first by mutableStateOf(true)
        activity.setContent {
            AlbumSleeve(210, if (first) 1L else 2L, if (first) "A" else "B", artUrl = if (first) url else null)
        }
        rule.onNodeWithContentDescription("A").assertIsDisplayed()
        rule.runOnIdle { first = false }
        rule.onNodeWithText("B").assertIsDisplayed()
    }

    @Test fun everyStyleShowsControlsAndProgressForTheActiveSession() {
        show()
        data class Case(val session: BottomCompanion, val toggle: String, val close: String, val progress: Float)
        val cases = listOf(
            Case(stage(music = playingMusic), "Play", "Stop and close music", 80f / 264),
            Case(stage(p2p = tvCast), "Pause", "Stop casting", 3000f / 9960),
            Case(stage(video = film, videoMode = VideoDisplayMode.BackgroundAudio), "Pause", "Stop background audio", 2400f / 10140),
        )
        val progress = SemanticsMatcher.keyIsDefined(SemanticsProperties.ProgressBarRangeInfo)
        for (layout in LayoutDirection.entries) for (style in NavbarStyle.entries) {
            direction = layout
            NavbarLabState.style = style
            live = BottomCompanion.None
            rule.waitForIdle()
            assertEquals("$layout $style idle", 0, rule.onAllNodes(progress, useUnmergedTree = true).fetchSemanticsNodes().size)
            for (case in cases) {
                live = case.session
                rule.waitForIdle()
                rule.onNodeWithContentDescription(case.toggle).assertIsDisplayed()
                rule.onNodeWithContentDescription(case.close).assertIsDisplayed()
                val actual = rule.onNode(progress, useUnmergedTree = true).fetchSemanticsNode()
                    .config[SemanticsProperties.ProgressBarRangeInfo].current
                assertEquals("$layout $style ${case.close}", case.progress, actual, 0.001f)
            }
        }
    }

    /**
     * While the media loads, every style keeps the slot's Pause button clickable, with a loading ring around it, and
     * a tap pauses (music, sound-only video) or sends the cast's toggle; it never opens the player instead.
     */
    @Test fun everyStyleKeepsPauseWorkingWhileTheSessionLoads() {
        show()
        var videoToggles = 0
        model.registerVideoControls(object : VideoControlBridge {
            override fun play() = Unit
            override fun pause() = Unit
            override fun togglePlayPause() { videoToggles++ }
            override fun seekBy(deltaMs: Long) = Unit
            override fun seekTo(positionMs: Long) = Unit
            override fun stop() = Unit
        })
        model.videoBuffering.value = true
        @Suppress("UNCHECKED_CAST")
        val musicFlow = model.music.javaClass.getDeclaredField("_state").apply { isAccessible = true }
            .get(model.music) as MutableStateFlow<MusicState>
        val loadingCast = tvCast.copy(state = tvCast.state.copy(buffering = true))
        for (layout in LayoutDirection.entries) for (style in NavbarStyle.entries) {
            direction = layout
            NavbarLabState.style = style
            for (name in listOf("music", "cast", "sound-only video")) {
                musicFlow.value = playingMusic.copy(buffering = true)
                val togglesBefore = videoToggles
                live = when (name) {
                    "music" -> stage(music = playingMusic)
                    "cast" -> stage(p2p = loadingCast)
                    else -> stage(video = film, videoMode = VideoDisplayMode.BackgroundAudio)
                }
                rule.waitForIdle()
                val pause = rule.onNode(hasContentDescription("Pause") and hasStateDescription("Loading"))
                pause.assertIsDisplayed().assertHasClickAction()
                if (name == "cast") continue
                pause.performClick()
                rule.waitForIdle()
                when (name) {
                    "music" -> assertEquals("$layout $style: Pause stops the loading music", false, model.musicState.value.playing)
                    else -> assertEquals("$layout $style: Pause reaches the loading video", togglesBefore + 1, videoToggles)
                }
            }
        }
    }

    private fun stage(
        p2p: CastSession? = null,
        video: ActiveVideo? = null,
        videoMode: VideoDisplayMode = VideoDisplayMode.Closed,
        music: MusicState = MusicState(),
    ) = BottomCompanionTest().companion(p2p = p2p, video = video, videoMode = videoMode, music = music)

    private val track = TrackItem(
        entry = Entry(key = "t1", id = "album:ok:01", title = "Karma Police", size = 1L, sha256 = "sha", local = true, streamUrl = ""),
        title = "Karma Police",
        artist = "Radiohead",
        album = "OK Computer",
        albumKey = "album:ok",
        hue = 210,
        seed = 7L,
    )
    private val playingMusic = MusicState(
        queue = listOf(track),
        order = listOf(0),
        index = 0,
        playing = true,
        positionMs = 80_000L,
        durationMs = 264_000L,
    )
    private val tvCast = CastSession(
        receiverId = "tv-1",
        receiverName = "Living room TV",
        state = CastPlaybackState(
            status = "playing",
            playing = true,
            entry = CastEntryMeta(title = "Dune: Part Two"),
            positionMs = 3_000_000L,
            durationMs = 9_960_000L,
        ),
    )
    private val film = ActiveVideo(
        entry = Entry(key = "v1", id = "local:interstellar", title = "Interstellar", size = 1L, sha256 = "sha", local = true, streamUrl = ""),
    )

    private companion object {
        const val KEY_CAP = "nav.keycap"
    }
}
