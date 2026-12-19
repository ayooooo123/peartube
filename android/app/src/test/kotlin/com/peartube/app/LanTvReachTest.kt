package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** When the LAN TV remote says the connected TV stopped answering. */
class LanTvReachTest {
    /**
     * Loaded by name: CI proof runs this file against the base revision too, where the class is missing,
     * and only an assertion failure there proves the regression.
     */
    private class Reach(private val value: Any) {
        val unreachable: Boolean get() = value.javaClass.getMethod("getUnreachable").invoke(value) as Boolean

        fun read(id: String, ok: Boolean) =
            Reach(value.javaClass.getMethod("read", String::class.java, Boolean::class.javaPrimitiveType).invoke(value, id, ok)!!)

        companion object {
            private val cls = runCatching { Class.forName("com.peartube.app.LanTvReach") }.getOrNull()

            fun connectedTo(id: String): Reach {
                assertNotNull("the remote tracks whether the connected TV answers", cls)
                return Reach(cls!!.getConstructor(String::class.java, Int::class.javaPrimitiveType).newInstance(id, 0))
            }
        }
    }

    @Test
    fun twoMissedReadsInARowMarkTheTvUnreachable() {
        val once = Reach.connectedTo("bedroom").read("bedroom", ok = false)
        assertFalse(once.unreachable)
        assertTrue(once.read("bedroom", ok = false).unreachable)
    }

    @Test
    fun aMissOnTheTvTheUserLeftDoesNotCountForTheNewOne() {
        // The user switched from the living room TV to the bedroom TV; a slow read of the old TV fails late.
        val reach = Reach.connectedTo("bedroom").read("living-room", ok = false).read("bedroom", ok = false)
        assertFalse(reach.unreachable)
        // A late success from the old TV does not hide misses on the new one either.
        assertTrue(reach.read("living-room", ok = true).read("bedroom", ok = false).unreachable)
    }

    private fun afterRead(current: LanTvCastSession?, read: LanTvCastSession): LanTvCastSession? {
        val file = runCatching { Class.forName("com.peartube.app.CastRemoteFeedbackKt") }.getOrNull()
        assertNotNull("the remote checks which TV a state read came from", file)
        val method = file!!.getMethod("lanTvSessionAfterRead", LanTvCastSession::class.java, LanTvCastSession::class.java)
        return method.invoke(null, current, read) as LanTvCastSession?
    }

    @Test
    fun aLateReadFromTheTvTheUserLeftDoesNotReplaceTheNewSession() {
        val livingRoom = LanTvCastDevice(id = "living-room", name = "Living room", host = "192.0.2.10", port = 8080)
        val bedroom = LanTvCastDevice(id = "bedroom", name = "Bedroom", host = "192.0.2.11", port = 8080)
        // The user selects the living room TV, then the bedroom TV before the living room TV answers.
        val connected = LanTvCastSession(device = bedroom)
        val lateLivingRoom = LanTvCastSession(device = livingRoom, title = "Old show", playing = true)
        assertEquals(connected, afterRead(connected, lateLivingRoom))
        // After a disconnect, a late answer does not reconnect the TV.
        assertEquals(null, afterRead(null, lateLivingRoom))
        // The bedroom TV's own answer does replace its placeholder.
        val bedroomState = LanTvCastSession(device = bedroom, title = "New show", playing = true)
        assertEquals(bedroomState, afterRead(connected, bedroomState))
    }

    @Test
    fun anySuccessfulReadClearsEarlierMisses() {
        // A miss from the background poll, then the TVs sheet or a remote command reads the TV successfully.
        val reach = Reach.connectedTo("bedroom").read("bedroom", ok = false).read("bedroom", ok = true)
        assertFalse(reach.read("bedroom", ok = false).unreachable)
    }
}
