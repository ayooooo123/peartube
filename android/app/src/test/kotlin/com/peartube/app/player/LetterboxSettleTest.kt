package com.peartube.app.player

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/**
 * Bar detection read a video frame back from the GPU four times a second for as long as a video
 * played. Reads must thin out once the answer holds, and start again for a new picture.
 */
class LetterboxSettleTest {
    private val size = 32

    /** A frame with black rows above [top] and from [bottom] on, and a changing picture between. */
    private fun frame(seed: Int, top: Int, bottom: Int): IntArray {
        val random = Random(seed)
        return IntArray(size * size) { i ->
            val y = i / size
            if (y < top || y >= bottom) 0xff000000.toInt() else {
                val v = 100 + random.nextInt(100)
                (0xff shl 24) or (v shl 16) or (v shl 8) or v
            }
        }
    }

    private val darkFrame = IntArray(size * size) { 0xff000000.toInt() }

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private fun Letterbox.isSettled(): Boolean {
        val getter = runCatching { Letterbox::class.java.getMethod("getSettled") }.getOrNull()
        assertNotNull("bar detection says when to stop reading frames back", getter)
        return getter!!.invoke(this) as Boolean
    }

    // PlayerHost.shown() reads a shown frame back only when this says yes.
    private fun Letterbox.readsNextFrame(): Boolean {
        val gate = runCatching { Letterbox::class.java.getMethod("wantsFrame") }.getOrNull()
        assertNotNull("bar detection says which shown frames to read back", gate)
        return gate!!.invoke(this) as Boolean
    }

    private fun Letterbox.framesUntilSettled(limit: Int, next: (Int) -> IntArray): Int? {
        for (n in 1..limit) {
            add(next(n), size, size)
            if (isSettled()) return n
        }
        return null
    }

    @Test fun barsFoundInChangingFramesSettleSoon() {
        val letterbox = Letterbox()
        assertFalse("nothing seen yet", letterbox.isSettled())
        val settledAt = letterbox.framesUntilSettled(60) { frame(it, top = 6, bottom = 26) }
        assertNotNull("steady bars stop the reads", settledAt)
        assertTrue("the cut is decided before reads stop", settledAt!! > 6)
        val crop = letterbox.add(frame(99, top = 6, bottom = 26), size, size)
        assertNotNull("the bars are cut", crop)
    }

    @Test fun aSceneThatOpensUpBeforeTheEndKeepsReadsGoing() {
        val steady = Letterbox().framesUntilSettled(60) { frame(it, top = 6, bottom = 26) }
        assertNotNull(steady)
        // Same frames, but the picture opens up one frame before the steady run would stop.
        val opened = Letterbox().framesUntilSettled(120) { n ->
            if (n < steady!!) frame(n, top = 6, bottom = 26) else frame(n, top = 2, bottom = 30)
        }
        assertNotNull(opened)
        assertTrue("a wider picture starts the count again", opened!! > steady!!)
    }

    @Test fun darkOrStillFramesStopAfterABoundedNumberOfReads() {
        val dark = Letterbox()
        repeat(10) { dark.add(darkFrame, size, size) }
        assertFalse("a dark opening is not yet an answer", dark.isSettled())
        assertNotNull("dark frames never decide, but reads still end", dark.framesUntilSettled(1_000) { darkFrame })

        val still = Letterbox()
        val picture = frame(7, top = 6, bottom = 26)
        assertNotNull("one picture shown again and again ends the reads", still.framesUntilSettled(1_000) { picture })
    }

    @Test fun aSettledAnswerReadsOnlyAFewShownFrames() {
        val letterbox = Letterbox()
        assertTrue("every shown frame is read before an answer", (1..40).all { letterbox.readsNextFrame() })
        assertNotNull(letterbox.framesUntilSettled(60) { frame(it, top = 6, bottom = 26) })
        val reads = (1..200).count { letterbox.readsNextFrame() }
        assertTrue("a settled answer stops reading most frames back, read $reads of 200", reads <= 20)
        assertTrue("a settled answer still reads some frames back, read $reads of 200", reads >= 5)
    }

    @Test fun aDarkEdgedOpeningSceneDoesNotCropTheWholeVideo() {
        val letterbox = Letterbox()
        // A night scene: its top and bottom rows read as black as bars do.
        assertNotNull(letterbox.framesUntilSettled(60) { frame(it, top = 6, bottom = 26) })
        assertNotNull("the dark edges are cut at first", letterbox.add(frame(61, top = 6, bottom = 26), size, size))
        // Later scenes fill the frame; feed only the frames the player would read back.
        var crop: Crop? = Crop(0f, 0f, 1f, 1f)
        for (n in 1..100) if (letterbox.readsNextFrame()) crop = letterbox.add(frame(100 + n, top = 0, bottom = size), size, size)
        assertEquals("a scene that lights the edges shows the whole picture again", null, crop)
    }

    @Test fun aNewPictureStartsReadsAgain() {
        val letterbox = Letterbox()
        assertNotNull(letterbox.framesUntilSettled(60) { frame(it, top = 6, bottom = 26) })
        letterbox.reset()
        assertFalse(letterbox.isSettled())
        // A new frame size is a new picture too.
        assertNotNull(letterbox.framesUntilSettled(60) { frame(it, top = 6, bottom = 26) })
        letterbox.add(IntArray(16 * 16), 16, 16)
        assertEquals(false, letterbox.isSettled())
    }
}
