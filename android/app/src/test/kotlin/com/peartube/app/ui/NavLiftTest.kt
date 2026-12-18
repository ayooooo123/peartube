package com.peartube.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The bar's thumb slide: a 408 px bar with 4 px padding holds a 400 px track of four 100 px rooms. */
class NavLiftTest {
    private val bar = 408f
    private val inset = 4f
    private val track = 400f
    private fun drag() = LiftDrag(thresholdPx = 14f, trackInsetPx = inset, stretchPx = 12f, rooms = 4)

    @Test fun roomUnderTheThumbFollowsEqualSlotsAndClampsToTheEndRooms() {
        assertEquals(0, NavLift.roomAt(0f, track, 4))
        assertEquals(0, NavLift.roomAt(99.9f, track, 4))
        assertEquals(1, NavLift.roomAt(100f, track, 4))
        assertEquals(3, NavLift.roomAt(399f, track, 4))
        assertEquals(3, NavLift.roomAt(450f, track, 4))
        assertEquals(0, NavLift.roomAt(-20f, track, 4))
        assertEquals(0, NavLift.roomAt(50f, 0f, 4))
    }

    @Test fun aPressStaysATapUntilTheSlidePassesTheThreshold() {
        assertFalse(NavLift.passedThreshold(14f, 14f))
        assertTrue(NavLift.passedThreshold(14.1f, 14f))
        assertTrue(NavLift.passedThreshold(-15f, 14f))
    }

    @Test fun lensFollowsTheThumbOneToOneInsideTheTrack() {
        assertEquals(150f, NavLift.lensLeft(200f, track, 4, 12f), 0.001f)
        assertEquals(151f, NavLift.lensLeft(201f, track, 4, 12f), 0.001f)
        assertEquals(0f, NavLift.lensLeft(50f, track, 4, 12f), 0.001f)
        assertEquals(300f, NavLift.lensLeft(350f, track, 4, 12f), 0.001f)
    }

    @Test fun lensRubberBandsAThirdOfTheOvershootUpToTheStretch() {
        assertEquals(-3f, NavLift.lensLeft(41f, track, 4, 12f), 0.001f)
        assertEquals(-12f, NavLift.lensLeft(-1000f, track, 4, 12f), 0.001f)
        assertEquals(310f, NavLift.lensLeft(380f, track, 4, 12f), 0.001f)
        assertEquals(312f, NavLift.lensLeft(2000f, track, 4, 12f), 0.001f)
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
