package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** What the phone's TV remote says about the receiver, and where its scrubber rests after a seek or skip. */
class CastRemoteFeedbackTest {
    /**
     * The feedback API, loaded by name: CI proof runs this file against the base revision too, where
     * it is missing, and only an assertion failure there proves the regression.
     */
    private object Feedback {
        private val file = runCatching { Class.forName("com.peartube.app.CastRemoteFeedbackKt") }.getOrNull()
        private val hold = runCatching { Class.forName("com.peartube.app.CastSeekHold") }.getOrNull()

        /** [line, badge, tone] */
        fun label(state: CastPlaybackState, tv: String, reconnecting: Boolean): List<String> {
            assertNotNull("the remote names the receiver's state", file)
            val method = file!!.getMethod(
                "castStateLabel",
                CastPlaybackState::class.java,
                String::class.java,
                Boolean::class.javaPrimitiveType,
            )
            val label = method.invoke(null, state, tv, reconnecting)!!
            return listOf("getLine", "getBadge", "getTone").map { label.javaClass.getMethod(it).invoke(label).toString() }
        }

        fun settled(targetMs: Long, startedMs: Long, reportedMs: Long, nowMs: Long): Boolean {
            assertNotNull("the remote holds a seek target until the TV reports it", hold)
            val cls = hold!!
            val h = cls.getConstructor(Long::class.javaPrimitiveType, Long::class.javaPrimitiveType)
                .newInstance(targetMs, startedMs)
            return cls.getMethod("settled", Long::class.javaPrimitiveType, Long::class.javaPrimitiveType)
                .invoke(h, reportedMs, nowMs) as Boolean
        }

        fun holdMs(): Long {
            assertNotNull("the remote holds a seek target until the TV reports it", hold)
            return hold!!.getField("HOLD_MS").getLong(null)
        }

        fun skipTarget(shownMs: Long, deltaMs: Long, durationMs: Long): Long {
            assertNotNull("the remote computes skip targets", file)
            val long = Long::class.javaPrimitiveType
            return file!!.getMethod("castSkipTarget", long, long, long).invoke(null, shownMs, deltaMs, durationMs) as Long
        }
    }

    private fun state(
        status: String = "playing",
        playing: Boolean = true,
        buffering: Boolean = false,
        ended: Boolean = false,
        error: String? = null,
    ) = CastPlaybackState(status = status, playing = playing, buffering = buffering, ended = ended, error = error)

    @Test
    fun waitsAndFailuresAreNamedInsteadOfShownAsPlaying() {
        val tv = "Living room"
        assertEquals(
            listOf("Starting on $tv…", "Starting…", "Waiting"),
            Feedback.label(state(status = "loading", playing = false), tv, reconnecting = false),
        )
        // The receiver keeps playing=true while it buffers; buffering still wins.
        assertEquals(
            listOf("Buffering on $tv…", "Buffering…", "Waiting"),
            Feedback.label(state(status = "buffering", buffering = true), tv, reconnecting = false),
        )
        assertEquals("Failed", Feedback.label(state(status = "error", playing = false, error = "decode failed"), tv, false)[2])
        assertEquals("Finished on $tv", Feedback.label(state(status = "ended", playing = false, ended = true), tv, false)[0])
        assertEquals("Reconnecting", Feedback.label(state(status = "loading"), tv, reconnecting = true)[1])
        assertEquals(listOf("Casting to $tv", "P2P Direct", "Live"), Feedback.label(state(), tv, reconnecting = false))
        assertEquals("Paused on $tv", Feedback.label(state(status = "paused", playing = false), tv, false)[0])
    }

    @Test
    fun seekHoldKeepsTheTargetUntilTheTvReportsIt() {
        val target = 600_000L
        val start = 1_000L
        // The next poll still carries the pre-seek position: keep showing the target.
        assertFalse(Feedback.settled(target, start, reportedMs = 120_000L, nowMs = 3_000L))
        // The TV landed and played on for the 2.5 s since the seek.
        assertTrue(Feedback.settled(target, start, reportedMs = 602_500L, nowMs = 3_500L))
        // A slightly early keyframe counts as landed.
        assertTrue(Feedback.settled(target, start, reportedMs = 599_000L, nowMs = 2_000L))
        // A TV that never reports the target releases the hold.
        assertTrue(Feedback.settled(target, start, reportedMs = 120_000L, nowMs = start + Feedback.holdMs()))
    }

    @Test
    fun skipTargetsStayInsideTheMedia() {
        assertEquals(0L, Feedback.skipTarget(4_000L, -15_000L, 60_000L))
        assertEquals(60_000L, Feedback.skipTarget(55_000L, 15_000L, 60_000L))
        // Live streams report no duration: only the lower bound applies.
        assertEquals(75_000L, Feedback.skipTarget(60_000L, 15_000L, 0L))
    }
}
