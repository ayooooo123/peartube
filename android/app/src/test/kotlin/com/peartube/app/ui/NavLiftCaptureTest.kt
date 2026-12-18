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
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.currentComposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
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
import com.peartube.app.ChromecastStatus
import com.peartube.app.Entry
import com.peartube.app.LanTvCastSession
import com.peartube.app.MusicState
import com.peartube.app.Room
import com.peartube.app.TrackItem
import com.peartube.app.VideoDisplayMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.lang.reflect.Method
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * The phone bar's thumb slide drawn and driven end to end: press, slide over Watch and Find, lift; and the one
 * embedded slot for each live session (music, a cast, a video playing as sound only).
 * Each step is saved as a PNG under build/nav-lift/ at the size of the design's nav-lift-*.png (390 x 330 dp at 2x).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h330dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class NavLiftCaptureTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var activity: ComponentActivity
    private val haptics = mutableListOf<HapticFeedbackType>()
    private val picks = mutableListOf<Int>()
    private val density = 2f

    /** What the slot shows (a StageView); null shows the four rooms. */
    private var live by mutableStateOf<Any?>(null)

    private fun show(stage: Any? = null, reducedMotion: Boolean = false) {
        live = stage
        val liftCapsule = Lift.method("ui.PearlOrbNavigatorKt", "LiftCapsule")
        val fusedStage = Lift.method("ui.FusedStageKt", "FusedStage")
        val rooms = Lift.method("ui.PearlOrbNavigatorKt", "getISLAND_ROOMS").invoke(null) as List<*>
        activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
        activity.actionBar?.hide()
        val recorder = object : HapticFeedback {
            override fun performHapticFeedback(hapticFeedbackType: HapticFeedbackType) {
                haptics += hapticFeedbackType
            }
        }
        activity.setContent {
            var current by remember { mutableStateOf(Room.Home) }
            CompositionLocalProvider(LocalHapticFeedback provides recorder) {
                Box(Modifier.fillMaxSize().background(Bg)) {
                    Column(Modifier.padding(22.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                        Text("Your artists", color = Ink, fontSize = 22.sp)
                        repeat(3) { Box(Modifier.fillMaxWidth().height(52.dp).clip(CardShape).background(CardBg)) }
                    }
                    Row(
                        modifier = Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 12.dp)
                            .height(68.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        val view = live
                        val slot: @Composable (Modifier) -> Unit = { at ->
                            if (view != null) fusedStage.compose(view, { _: Boolean -> }, {}, at, true)
                        }
                        // LiftCapsule(rooms, current, folded, expanded, rimAccent, onPick, modifier, reducedMotion, stage)
                        liftCapsule.compose(
                            rooms,
                            current,
                            view != null,
                            false,
                            FloatEdge.value.toLong(),
                            { i: Int ->
                                picks += i
                                current = rooms[i]!!.let { it.javaClass.getMethod("getRoom").invoke(it) as Room }
                            },
                            Modifier.weight(1f).testTag(CAPSULE),
                            reducedMotion,
                            slot,
                        )
                        Box(Modifier.size(50.dp).clip(CircleShape).background(CardBg))
                    }
                }
            }
        }
        rule.waitForIdle()
    }

    private val capsule get() = rule.onNodeWithTag(CAPSULE).fetchSemanticsNode().boundsInWindow

    /** Center of room [i] in the capsule's own coordinates (the track sits 4 dp inside the capsule). */
    private fun roomCenter(i: Int): Offset {
        val inset = 4 * density
        val slot = (capsule.width - inset * 2) / 4
        return Offset(inset + slot * (i + 0.5f), capsule.height / 2)
    }

    private var thumb = Offset.Zero

    private fun press(at: Offset) {
        thumb = at
        rule.onNodeWithTag(CAPSULE).performTouchInput { down(at) }
    }

    private fun slideTo(target: Offset) {
        val from = thumb
        thumb = target
        rule.onNodeWithTag(CAPSULE).performTouchInput {
            val steps = (abs(target.x - from.x) / 8f).roundToInt().coerceAtLeast(1)
            for (s in 1..steps) moveTo(Offset(from.x + (target.x - from.x) * s / steps, target.y))
        }
    }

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

    /** The key cap rises over room [room]: centered on it and at least 14 dp above the bar. */
    private fun assertKeyCapOver(room: Int) {
        val caps = keyCaps()
        assertEquals("one key cap", 1, caps.size)
        val cap = caps.single().boundsInWindow
        val roomX = capsule.left + roomCenter(room).x
        assertEquals("key cap centered on room $room", roomX, cap.center.x, 2 * density)
        assertTrue("key cap clears the bar by 14 dp (gap ${(capsule.top - cap.bottom) / density} dp)", capsule.top - cap.bottom >= 14 * density)
    }

    @Test fun slideLiftsEachRoomAboveTheThumbAndOpensTheLastOnLift() {
        show()
        press(roomCenter(0))
        capture("lift-press")
        assertEquals("a press alone lifts nothing", 0, keyCaps().size)

        slideTo(roomCenter(1))
        capture("lift-watch")
        assertKeyCapOver(1)

        slideTo(roomCenter(3))
        capture("lift-search")
        assertKeyCapOver(3)

        rule.onNodeWithTag(CAPSULE).performTouchInput { up() }
        capture("lift-release")
        assertEquals("the lift opens Find", listOf(3), picks)
        assertEquals("the key cap drops on lift", 0, keyCaps().size)
        val tick = HapticFeedbackType.SegmentTick
        assertEquals(
            "one light tick per new room, one firm tick on lift",
            listOf(tick, tick, tick, tick, HapticFeedbackType.Confirm),
            haptics,
        )
    }

    @Test fun aTapOpensTheRoomAndNeverLiftsAKeyCap() {
        show()
        press(roomCenter(2))
        assertEquals(0, keyCaps().size)
        rule.onNodeWithTag(CAPSULE).performTouchInput { up() }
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
        val image = capture("lift-reduced-motion")
        val cap = keyCaps().single().boundsInWindow
        val pixel = image.getPixel(cap.center.x.roundToInt(), (cap.top + 6 * density).roundToInt())
        assertEquals("key cap face is solid Pearl at once", Pearl.toArgb(), pixel)
    }

    @Test fun aSlideFromAnywhereOnTheFoldedRoomCircleUnfoldsAndLiftsTheRoom() {
        show(stage(music = playingMusic))
        val anchor = rule.onNodeWithTag("nav.anchor").fetchSemanticsNode().boundsInWindow
        assertEquals("the folded room circle is 56 dp", 56f, anchor.width / density, 0.5f)
        rule.onNodeWithText("Home").assertIsDisplayed()
        capture("lift-folded")
        // Start near the circle's right edge, not its center.
        press(Offset(anchor.right - 6 * density - capsule.left, capsule.height / 2))
        slideTo(roomCenter(1))
        capture("lift-folded-watch")
        assertKeyCapOver(1)
        rule.onNodeWithTag(CAPSULE).performTouchInput { up() }
        rule.waitForIdle()
        assertEquals(listOf(1), picks)
        // From the circle's edge the slide unfolds the rooms with the thumb already over Watch: one tick, then the lift.
        assertEquals(listOf(HapticFeedbackType.SegmentTick, HapticFeedbackType.Confirm), haptics)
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
        rule.onNodeWithText("Home").assertIsDisplayed()
    }

    /** The slot's view for these sessions: bottomCompanion picks the session as App does, stageView draws it. */
    private fun stage(
        p2p: CastSession? = null,
        video: ActiveVideo? = null,
        videoMode: VideoDisplayMode = VideoDisplayMode.Closed,
        music: MusicState = MusicState(),
    ): Any? {
        val flag = Boolean::class.javaPrimitiveType
        val pick = Lift.method(
            "BottomCompanionKt", "bottomCompanion",
            CastSession::class.java, flag, CastSession::class.java, ChromecastStatus::class.java,
            LanTvCastSession::class.java, flag, ActiveVideo::class.java, VideoDisplayMode::class.java, MusicState::class.java,
        )
        val companion = pick.invoke(null, p2p, false, null, ChromecastStatus(), null, false, video, videoMode, music)
        val transport = Lift.type("ui.VideoTransport")
            .getConstructor(flag, flag, Long::class.javaPrimitiveType, Long::class.javaPrimitiveType)
            .newInstance(true, false, 2_400_000L, 10_140_000L)
        return Lift.method("ui.FusedStageKt", "stageView").invoke(null, companion, music, transport)
    }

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

    /**
     * This PR's bar parts, reached by name: CI proof also runs this file against main, where they are missing, and
     * only an assertion failure there proves the change.
     */
    private object Lift {
        fun type(name: String): Class<*> {
            val found = runCatching { Class.forName("com.peartube.app.$name") }.getOrNull()
            assertNotNull("the app has $name", found)
            return found!!
        }

        /** [name] in [owner]; with no [params], the one method of that name (or its value-class mangled form). */
        fun method(owner: String, name: String, vararg params: Class<*>?): Method {
            val found = runCatching {
                val type = Class.forName("com.peartube.app.$owner")
                if (params.isNotEmpty()) type.getDeclaredMethod(name, *params)
                else type.declaredMethods.single { it.name == name || (it.name.startsWith("$name-") && '$' !in it.name) }
            }.getOrNull()
            assertNotNull("the app has $owner.$name", found)
            return found!!.apply { isAccessible = true }
        }
    }

    /** Calls a composable found by [Lift.method] with its declared [args]; the compiler's flags after the composer are 0. */
    @Composable
    private fun Method.compose(vararg args: Any?) {
        val flags = Array<Any?>(parameterCount - args.size - 1) { 0 }
        invoke(null, *args, currentComposer, *flags)
    }

    private companion object {
        const val CAPSULE = "nav.capsule"
        const val KEY_CAP = "nav.keycap"
    }
}
