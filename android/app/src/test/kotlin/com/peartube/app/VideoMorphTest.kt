package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoMorphTest {
    private val mini = PixelRect(330, 1200, 766, 1446)
    private val full = PixelRect(0, 96, 780, 536)
    private val fling = 1_700f
    private val minFlingDrag = 48f

    @Test
    fun thePictureRestsExactlyInEachBoxAndStaysBetweenThemOnTheWay() {
        assertEquals(mini, morphVideoRect(mini, full, 0f))
        assertEquals(full, morphVideoRect(mini, full, 1f))
        assertEquals(mini, morphVideoRect(mini, full, -0.2f))
        assertEquals(full, morphVideoRect(mini, full, 1.2f))
        val half = morphVideoRect(mini, full, 0.5f)
        assertEquals(PixelRect(165, 648, 773, 991), half)
        var last = mini
        for (step in 1..20) {
            val box = morphVideoRect(mini, full, step / 20f)
            assertTrue("The picture only grows on the way up, got $box after $last", box.width >= last.width && box.top <= last.top)
            last = box
        }
    }

    @Test
    fun aSlowReleaseDecidesByItsShareOfTheWay() {
        val travel = 1_000f
        assertFalse(shouldCollapseOnRelease(0f, travel, 0f, fling, minFlingDrag))
        assertFalse(shouldCollapseOnRelease(349f, travel, 0f, fling, minFlingDrag))
        assertTrue(shouldCollapseOnRelease(350f, travel, 0f, fling, minFlingDrag))
        assertTrue(shouldCollapseOnRelease(900f, travel, 600f, fling, minFlingDrag))
        // A slow release that drifts up does not undo a long drag.
        assertTrue(shouldCollapseOnRelease(600f, travel, -400f, fling, minFlingDrag))
    }

    @Test
    fun aFastReleaseDecidesByItsDirection() {
        val travel = 1_000f
        assertTrue(shouldCollapseOnRelease(60f, travel, 2_400f, fling, minFlingDrag))
        // A tap that slips is not a fling.
        assertFalse(shouldCollapseOnRelease(40f, travel, 2_400f, fling, minFlingDrag))
        // A flick back up keeps the full page, however far the picture came down.
        assertFalse(shouldCollapseOnRelease(800f, travel, -2_400f, fling, minFlingDrag))
        assertFalse(shouldCollapseOnRelease(100f, 0f, 2_400f, fling, minFlingDrag))
    }

    @Test
    fun aFullDragCoversTheDistanceBetweenTheTwoPictures() {
        assertEquals(1_007f, morphDragTravelPx(mini, full, minTravelPx = 320f, fallbackPx = 500f), 0.01f)
        assertEquals(500f, morphDragTravelPx(null, full, minTravelPx = 320f, fallbackPx = 500f), 0.01f)
        assertEquals(320f, morphDragTravelPx(full, full, minTravelPx = 320f, fallbackPx = 500f), 0.01f)
    }

    @Test
    fun eachPagesControlsFadeAtItsOwnEndOfTheTravel() {
        assertEquals(1f, morphMiniChromeAlpha(0f), 0f)
        assertEquals(0f, morphMiniChromeAlpha(VideoMorph.MINI_CHROME_END), 0f)
        assertEquals(0f, morphFullChromeAlpha(VideoMorph.FULL_CHROME_START), 0f)
        assertEquals(1f, morphFullChromeAlpha(1f), 0f)
        assertEquals(0f, morphBackdropAlpha(0f), 0f)
        assertEquals(1f, morphBackdropAlpha(VideoMorph.BACKDROP_END), 0f)
        // The page behind is covered before the full page's controls show over it.
        for (step in 0..20) {
            val f = step / 20f
            if (morphFullChromeAlpha(f) > 0.5f) assertEquals(1f, morphBackdropAlpha(f), 0f)
            if (morphMiniChromeAlpha(f) > 0f) assertEquals(0f, morphFullChromeAlpha(f), 0f)
        }
    }

}
