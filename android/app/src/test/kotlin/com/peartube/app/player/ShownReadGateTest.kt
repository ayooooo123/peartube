package com.peartube.app.player

import android.app.Application
import android.os.Looper
import androidx.activity.ComponentActivity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.random.Random

/**
 * Each read-back of a shown frame is a GPU copy of a full video frame. Once bar detection has its
 * answer, `PlayerHost.shown()` must pass over most frames instead of reading each one back.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class ShownReadGateTest {
    private val size = 32

    /** A frame with black rows above 6 and from 26 on, and a changing picture between. */
    private fun frame(seed: Int): IntArray {
        val random = Random(seed)
        return IntArray(size * size) { i ->
            val y = i / size
            if (y < 6 || y >= 26) 0xff000000.toInt() else {
                val v = 100 + random.nextInt(100)
                (0xff shl 24) or (v shl 16) or (v shl 8) or v
            }
        }
    }

    private fun PlayerHost.field(name: String): Any? =
        PlayerHost::class.java.getDeclaredField(name).apply { isAccessible = true }.get(this)

    // Loaded by name: CI proof runs this file against the base revision, where only an assertion failure proves the bug.
    private fun Letterbox.isSettled(): Boolean {
        val gate = runCatching { Letterbox::class.java.getMethod("wantsFrame") }.getOrNull()
        assertNotNull("bar detection says which shown frames to read back", gate)
        return Letterbox::class.java.getMethod("getSettled").invoke(this) as Boolean
    }

    @Test fun aSettledAnswerPassesOverTheNextShownFrame() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        val host = PlayerHost(activity)
        host.open()
        host.fit(16f / 9f)
        shadowOf(Looper.getMainLooper()).idle()

        val letterbox = host.field("letterbox") as Letterbox
        var n = 0
        while (!letterbox.isSettled() && n < 60) letterbox.add(frame(++n), size, size)
        assertTrue("steady bars settle bar detection", letterbox.isSettled())

        // A read-back here reaches Robolectric's SurfaceView holder, whose Surface is null.
        val failure = runCatching { host.shown(1) }.exceptionOrNull()
        assertEquals("shown() started a read-back of the frame", null, failure)
        assertEquals("a settled answer reads no frame back here", Long.MIN_VALUE, host.field("readPosition"))
    }
}
