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
        private val due: java.lang.reflect.Method
        private val done: java.lang.reflect.Method
        private val clear: java.lang.reflect.Method

        init {
            assertNotNull("the player has an HDR layer refresh policy", type)
            val cls = type!!
            target = cls.getDeclaredConstructor().newInstance()
            due = cls.getMethod("due", String::class.java, Long::class.javaPrimitiveType)
            done = cls.getMethod("done")
            clear = cls.getMethod("reset")
        }

        fun due(dynamicRange: String?, presentedFrames: Long): Boolean = due.invoke(target, dynamicRange, presentedFrames) as Boolean

        fun done() {
            done.invoke(target)
        }

        fun reset() {
            clear.invoke(target)
        }
    }

    private val refresh by lazy { Policy() }

    /**
     * Each sample is (dynamic range, frames counted so far), as PlayerHost sees them; a due
     * refresh takes effect unless [applies] says no layer took it. Returns the samples that refreshed.
     */
    private fun refreshesFor(
        vararg samples: Pair<String?, Long>,
        applies: (Pair<String?, Long>) -> Boolean = { true },
    ): List<Pair<String?, Long>> = samples.filter { sample ->
        refresh.due(sample.first, sample.second) && applies(sample).also { if (it) refresh.done() }
    }

    // Frames are counted when the decoder holds them, before rendering: the first counted HDR
    // frames may not be on screen yet, so a refresh then would report the old layer again.
    @Test
    fun hdrVideoRefreshesAfterItsFramesLeftTheDecoderAndOnceMoreLater() {
        val asked = refreshesFor(
            "HDR10" to 0L,
            "HDR10" to 1L,
            "HDR10" to 2L,
            "HDR10" to 3L,
            "HDR10" to 10L,
            "HDR10" to 59L,
            "HDR10" to 60L,
            "HDR10" to 200L,
            "HDR10" to 900L,
        )
        assertEquals(listOf("HDR10" to 3L, "HDR10" to 60L), asked)
    }

    @Test
    fun sdrOrUnknownVideoNeverRefreshes() {
        val asked = refreshesFor(null to 0L, null to 6L, "SDR" to 12L, "SDR" to 80L, "SDR" to 200L)
        assertEquals(emptyList<Pair<String?, Long>>(), asked)
    }

    // Paused on the first frame, buffering, or decoding audio only: the decoder holds no new frames.
    @Test
    fun waitsWhileNoNewFrameIsCounted() {
        val asked = refreshesFor("HLG" to 1L, "HLG" to 2L, "HLG" to 2L, "HLG" to 3L)
        assertEquals(emptyList<Pair<String?, Long>>(), asked)
        assertEquals(true, refresh.due("HLG", 4L))
    }

    // The range is known only after a few frames (headers parsed from the first packets).
    @Test
    fun hdrReportedMidPlaybackCountsFromThatSample() {
        val asked = refreshesFor("SDR" to 0L, "SDR" to 20L, "HDR10" to 40L, "HDR10" to 42L, "HDR10" to 43L, "HDR10" to 100L)
        assertEquals(listOf("HDR10" to 43L, "HDR10" to 100L), asked)
    }

    // No shown layer yet (views replaced, Surface not bound, hidden for Background Audio).
    @Test
    fun aRefreshNoLayerTookIsRetried() {
        val asked = refreshesFor(
            "HDR10" to 0L,
            "HDR10" to 3L,
            "HDR10" to 6L,
            "HDR10" to 9L,
            "HDR10" to 12L,
            applies = { (_, frames) -> frames >= 9L },
        )
        assertEquals(listOf("HDR10" to 9L), asked)
    }

    // A track or decoder change gives the layer frames of another HDR kind.
    @Test
    fun aNewHdrRangeRefreshesAgain() {
        val asked = refreshesFor(
            "HDR10" to 0L,
            "HDR10" to 5L,
            "Dolby Vision P8.1" to 10L,
            "Dolby Vision P8.1" to 12L,
            "Dolby Vision P8.1" to 13L,
        )
        assertEquals(listOf("HDR10" to 5L, "Dolby Vision P8.1" to 13L), asked)
    }

    @Test
    fun sdrBetweenTwoHdrStretchesRearmsTheRefresh() {
        val asked = refreshesFor("HDR10" to 0L, "HDR10" to 5L, "SDR" to 10L, "HDR10" to 20L, "HDR10" to 25L)
        assertEquals(listOf("HDR10" to 5L, "HDR10" to 25L), asked)
    }

    // New views, or the video Surface bound again (PiP, Background Audio): a new layer.
    @Test
    fun resetRefreshesTheNextLayerOfTheSameVideo() {
        assertEquals(listOf("HDR10" to 5L), refreshesFor("HDR10" to 0L, "HDR10" to 5L))
        refresh.reset()
        val asked = refreshesFor("HDR10" to 10L, "HDR10" to 12L, "HDR10" to 13L)
        assertEquals(listOf("HDR10" to 13L), asked)
    }
}
