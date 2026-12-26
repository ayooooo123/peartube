package com.peartube.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The bar's thumb slide: a 408 px bar with 4 px padding holds a 400 px track of four 100 px rooms. */
class NavLiftTest {
    private val bar = 408f
    private val inset = 4f
    private val track = 400f
    private fun drag() = Drag(threshold = 14f, inset = inset, stretch = 12f, rooms = 4)

    @Test fun roomUnderTheThumbFollowsEqualSlotsAndClampsToTheEndRooms() {
        assertEquals(0, roomAt(0f, track, 4))
        assertEquals(0, roomAt(99.9f, track, 4))
        assertEquals(1, roomAt(100f, track, 4))
        assertEquals(3, roomAt(399f, track, 4))
        assertEquals(3, roomAt(450f, track, 4))
        assertEquals(0, roomAt(-20f, track, 4))
        assertEquals(0, roomAt(50f, 0f, 4))
    }

    @Test fun aPressStaysATapUntilTheSlidePassesTheThreshold() {
        assertFalse(passedThreshold(14f, 14f))
        assertTrue(passedThreshold(14.1f, 14f))
        assertTrue(passedThreshold(-15f, 14f))
    }

    @Test fun lensFollowsTheThumbOneToOneInsideTheTrack() {
        assertEquals(150f, lensLeft(200f, track, 4, 12f), 0.001f)
        assertEquals(151f, lensLeft(201f, track, 4, 12f), 0.001f)
        assertEquals(0f, lensLeft(50f, track, 4, 12f), 0.001f)
        assertEquals(300f, lensLeft(350f, track, 4, 12f), 0.001f)
    }

    @Test fun lensRubberBandsAThirdOfTheOvershootUpToTheStretch() {
        assertEquals(-3f, lensLeft(41f, track, 4, 12f), 0.001f)
        assertEquals(-12f, lensLeft(-1000f, track, 4, 12f), 0.001f)
        assertEquals(310f, lensLeft(380f, track, 4, 12f), 0.001f)
        assertEquals(312f, lensLeft(2000f, track, 4, 12f), 0.001f)
    }

    @Test fun aTapNeverPicksThroughTheSlide() {
        val d = drag()
        d.start(54f, accepted = true)
        assertFalse(d.move(64f, bar))
        assertFalse(d.move(40f, bar))
        assertNull("no key cap under the threshold", d.room)
        assertNull(d.lensLeft)
        assertNull(d.end())
    }

    @Test fun ticksOnceForEachNewRoomAndNeverTwiceForTheSameRoom() {
        val d = drag()
        d.start(54f, accepted = true)
        assertTrue("crossing the threshold lifts Home", d.move(69f, bar))
        assertEquals(0, d.room)
        assertFalse(d.move(79f, bar))
        assertTrue("into Watch", d.move(119f, bar))
        assertEquals(1, d.room)
        assertFalse(d.move(124f, bar))
        assertFalse("back to Watch's left edge", d.move(104f, bar))
        assertEquals(1, d.room)
        assertTrue("one pixel further is Home again", d.move(103f, bar))
        assertEquals(0, d.room)
        assertFalse("back over the press point it is still a slide", d.move(54f, bar))
        assertEquals(0, d.room)
        assertEquals(0f, d.lensLeft!!, 0.001f)
        assertEquals(0, d.end())
        assertNull("the lift clears the slide", d.room)
    }

    @Test fun theLensStretchesPastTheFirstRoomWhileTheRoomStaysHome() {
        val d = drag()
        d.start(54f, accepted = true)
        d.move(-146f, bar)
        assertEquals(0, d.room)
        assertEquals(-12f, d.lensLeft!!, 0.001f)
    }

    @Test fun aPressOutsideTheSlidingPartIgnoresTheSlide() {
        val d = drag()
        d.start(300f, accepted = false)
        assertFalse(d.move(400f, bar))
        assertNull(d.room)
        assertNull(d.end())
    }
}

// The slide's math and LiftDrag are reached by name: CI proof also runs this file against main, where they are
// missing, and only an assertion failure there proves the change.
private val navLift: Any? = runCatching { Class.forName("com.peartube.app.ui.NavLift").getField("INSTANCE").get(null) }.getOrNull()

private fun lift(name: String, vararg args: Any): Any? {
    assertNotNull("the bar has its slide math", navLift)
    return navLift!!.javaClass.methods.single { it.name == name }.invoke(navLift, *args)
}

private fun roomAt(x: Float, trackWidth: Float, rooms: Int) = lift("roomAt", x, trackWidth, rooms) as Int
private fun passedThreshold(travelled: Float, thresholdPx: Float) = lift("passedThreshold", travelled, thresholdPx) as Boolean
private fun lensLeft(thumbX: Float, trackWidth: Float, rooms: Int, stretchPx: Float) =
    lift("lensLeft", thumbX, trackWidth, rooms, stretchPx) as Float

/** One slide through the bar's own LiftDrag. */
private class Drag(threshold: Float, inset: Float, stretch: Float, rooms: Int) {
    private val drag: Any

    init {
        val type = runCatching { Class.forName("com.peartube.app.ui.LiftDrag") }.getOrNull()
        assertNotNull("the bar has its slide", type)
        val float = Float::class.javaPrimitiveType
        drag = type!!.getConstructor(float, float, float, Int::class.javaPrimitiveType).newInstance(threshold, inset, stretch, rooms)
    }

    private fun call(name: String, vararg args: Any?): Any? = drag.javaClass.methods.single { it.name == name }.invoke(drag, *args)

    fun start(x: Float, accepted: Boolean) {
        call("start", x, accepted)
    }

    fun move(x: Float, barWidth: Float) = call("move", x, barWidth) as Boolean
    fun end() = call("end") as Int?
    val room get() = call("getRoom") as Int?
    val lensLeft get() = call("getLensLeft") as Float?
}
