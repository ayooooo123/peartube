package com.peartube.app.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/**
 * HDR video played dim until the volume panel appeared: SurfaceFlinger reported the video layer
 * to the display only when another window changed the hierarchy. These cases pin when the player
 * makes that report happen itself.
 */
class HdrLayerRefreshTest {
    /**
     * [HdrLayerRefresh], loaded by name: CI proof runs this file against the base revision too,
     * where the policy is missing, and only an assertion failure there proves the regression.
     */
    private class Policy {
        private val type = runCatching { Class.forName("com.peartube.app.player.HdrLayerRefresh") }.getOrNull()
        private val target: Any
        private val sample: java.lang.reflect.Method
        private val clear: java.lang.reflect.Method

        init {
            assertNotNull("the player has an HDR layer refresh policy", type)
            val cls = type!!
            target = cls.getDeclaredConstructor().newInstance()
            sample = cls.getMethod("onSample", String::class.java, Long::class.javaPrimitiveType)
            clear = cls.getMethod("reset")
        }

        fun onSample(dynamicRange: String?, positionMs: Long): Boolean = sample.invoke(target, dynamicRange, positionMs) as Boolean

        fun reset() {
            clear.invoke(target)
        }
    }

    private val refresh by lazy { Policy() }

    /** Positions are state samples; returns the samples that asked for a refresh. */
    private fun refreshesFor(vararg samples: Pair<String?, Long>): List<Pair<String?, Long>> =
        samples.filter { (range, position) -> refresh.onSample(range, position) }

    @Test
    fun hdrVideoRefreshesOnceAfterItsFirstFrameIsShown() {
        val asked = refreshesFor("HDR10" to 0L, "HDR10" to 0L, "HDR10" to 250L, "HDR10" to 500L, "HDR10" to 750L)
        assertEquals("one refresh, once playback moved past the first HDR sample", listOf("HDR10" to 250L), asked)
    }

    @Test
    fun sdrOrUnknownVideoNeverRefreshes() {
        val asked = refreshesFor(null to 0L, null to 250L, "SDR" to 500L, "SDR" to 750L, "SDR" to 1_000L)
        assertEquals(emptyList<Pair<String?, Long>>(), asked)
    }

    // Paused or still buffering at the start: no frame of the new range is known to be on screen.
    @Test
    fun waitsWhilePlaybackHasNotMoved() {
        val asked = refreshesFor("HLG" to 4_000L, "HLG" to 4_000L, "HLG" to 4_000L)
        assertEquals(emptyList<Pair<String?, Long>>(), asked)
        assertEquals(true, refresh.onSample("HLG", 4_040L))
    }

    // The range is known only after a few frames (headers parsed from the first packets).
    @Test
    fun hdrReportedMidPlaybackRefreshesAfterTheNextFrame() {
        val asked = refreshesFor("SDR" to 0L, "SDR" to 250L, "HDR10" to 500L, "HDR10" to 750L, "HDR10" to 1_000L)
        assertEquals(listOf("HDR10" to 750L), asked)
    }

    // A track or decoder change gives the layer frames of another HDR kind.
    @Test
    fun aNewHdrRangeRefreshesAgain() {
        val asked = refreshesFor(
            "HDR10" to 0L,
            "HDR10" to 250L,
            "Dolby Vision P8.1" to 500L,
            "Dolby Vision P8.1" to 750L,
            "Dolby Vision P8.1" to 1_000L,
        )
        assertEquals(listOf("HDR10" to 250L, "Dolby Vision P8.1" to 750L), asked)
    }

    @Test
    fun sdrBetweenTwoHdrStretchesRearmsTheRefresh() {
        val asked = refreshesFor("HDR10" to 0L, "HDR10" to 250L, "SDR" to 500L, "HDR10" to 750L, "HDR10" to 1_000L)
        assertEquals(listOf("HDR10" to 250L, "HDR10" to 1_000L), asked)
    }

    // New views, or the video Surface bound again (PiP, Background Audio): a new layer.
    @Test
    fun resetRefreshesTheNextLayerOfTheSameVideo() {
        assertEquals(listOf("HDR10" to 250L), refreshesFor("HDR10" to 0L, "HDR10" to 250L))
        refresh.reset()
        val asked = refreshesFor("HDR10" to 500L, "HDR10" to 500L, "HDR10" to 750L)
        assertEquals(listOf("HDR10" to 750L), asked)
    }
}
