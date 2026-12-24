package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoMorphTest {
    private val mini = PixelRect(330, 1200, 766, 1446)
    private val full = PixelRect(0, 96, 780, 536)
    private val fling = 1_700f
    private val minFlingDrag = 48f

    // Reached by name, so a tree without the motion fails each test by assertion.
    private fun call(name: String, vararg args: Any?): Any? {
        val method = runCatching { Class.forName("com.peartube.app.VideoMorphKt") }.getOrNull()
            ?.methods?.firstOrNull { it.name == name }
        assertNotNull("The motion between the mini player and the full page must define $name", method)
        return method!!.invoke(null, *args)
    }

    private fun rect(fraction: Float) = call("morphVideoRect", mini, full, fraction) as PixelRect
    private fun collapses(dragPx: Float, travelPx: Float, velocityY: Float) =
        call("shouldCollapseOnRelease", dragPx, travelPx, velocityY, fling, minFlingDrag) as Boolean
    private fun travel(mini: PixelRect?, full: PixelRect?) = call("morphDragTravelPx", mini, full, 320f, 500f) as Float
    private fun miniChrome(fraction: Float) = call("morphMiniChromeAlpha", fraction) as Float
    private fun fullChrome(fraction: Float) = call("morphFullChromeAlpha", fraction) as Float
    private fun backdrop(fraction: Float) = call("morphBackdropAlpha", fraction) as Float

    @Test
    fun thePictureRestsExactlyInEachBoxAndStaysBetweenThemOnTheWay() {
        assertEquals(mini, rect(0f))
        assertEquals(full, rect(1f))
        assertEquals(mini, rect(-0.2f))
        assertEquals(full, rect(1.2f))
        assertEquals(PixelRect(165, 648, 773, 991), rect(0.5f))
        var last = mini
        for (step in 1..20) {
            val box = rect(step / 20f)
            assertTrue("The picture only grows on the way up, got $box after $last", box.width >= last.width && box.top <= last.top)
            last = box
        }
    }

    @Test
    fun aSlowReleaseDecidesByItsShareOfTheWay() {
        assertFalse(collapses(0f, 1_000f, 0f))
        assertFalse(collapses(349f, 1_000f, 0f))
        assertTrue(collapses(350f, 1_000f, 0f))
        assertTrue(collapses(900f, 1_000f, 600f))
        // A slow release that drifts up does not undo a long drag.
        assertTrue(collapses(600f, 1_000f, -400f))
    }

    @Test
    fun aFastReleaseDecidesByItsDirection() {
        assertTrue(collapses(60f, 1_000f, 2_400f))
        // A tap that slips is not a fling.
        assertFalse(collapses(40f, 1_000f, 2_400f))
        // A flick back up keeps the full page, however far the picture came down.
        assertFalse(collapses(800f, 1_000f, -2_400f))
        assertFalse(collapses(100f, 0f, 2_400f))
    }

    @Test
    fun aFullDragCoversTheDistanceBetweenTheTwoPictures() {
        assertEquals(1_007f, travel(mini, full), 0.01f)
        assertEquals(500f, travel(null, full), 0.01f)
        assertEquals(320f, travel(full, full), 0.01f)
    }

    @Test
    fun eachPagesControlsFadeAtItsOwnEndOfTheTravel() {
        assertEquals(1f, miniChrome(0f), 0f)
        assertEquals(0f, miniChrome(0.2f), 0f)
        assertEquals(0f, fullChrome(0.55f), 0f)
        assertEquals(1f, fullChrome(1f), 0f)
        assertEquals(0f, backdrop(0f), 0f)
        assertEquals(1f, backdrop(0.7f), 0f)
        // The page behind is covered before the full page's controls show over it.
        for (step in 0..20) {
            val f = step / 20f
            if (fullChrome(f) > 0.5f) assertEquals(1f, backdrop(f), 0f)
            if (miniChrome(f) > 0f) assertEquals(0f, fullChrome(f), 0f)
        }
    }
}
