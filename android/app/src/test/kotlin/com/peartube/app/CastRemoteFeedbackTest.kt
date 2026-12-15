package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CastRemoteFeedbackTest {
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
            CastStateLabel("Starting on $tv…", "Starting…", CastTone.Waiting),
            castStateLabel(state(status = "loading", playing = false), tv, reconnecting = false),
        )
        // The receiver keeps playing=true while it buffers; buffering still wins.
        assertEquals(
            CastStateLabel("Buffering on $tv…", "Buffering…", CastTone.Waiting),
            castStateLabel(state(status = "buffering", buffering = true), tv, reconnecting = false),
        )
        assertEquals(
            CastTone.Failed,
            castStateLabel(state(status = "error", playing = false, error = "decode failed"), tv, false).tone,
        )
        assertEquals("Finished on $tv", castStateLabel(state(status = "ended", playing = false, ended = true), tv, false).line)
        assertEquals("Reconnecting", castStateLabel(state(status = "loading"), tv, reconnecting = true).badge)
        assertEquals(
            CastStateLabel("Casting to $tv", "P2P Direct", CastTone.Live),
            castStateLabel(state(), tv, reconnecting = false),
        )
        assertEquals("Paused on $tv", castStateLabel(state(status = "paused", playing = false), tv, false).line)
    }

    @Test
    fun seekHoldKeepsTheTargetUntilTheTvReportsIt() {
        val hold = CastSeekHold(targetMs = 600_000L, startedMs = 1_000L)
        // The next poll still carries the pre-seek position: keep showing the target.
        assertFalse(hold.settled(reportedMs = 120_000L, nowMs = 3_000L))
        // The TV landed and played on for the 2.5 s since the seek.
        assertTrue(hold.settled(reportedMs = 602_500L, nowMs = 3_500L))
        // A slightly early keyframe counts as landed.
        assertTrue(hold.settled(reportedMs = 599_000L, nowMs = 2_000L))
        // A TV that never reports the target releases the hold after HOLD_MS.
        assertTrue(hold.settled(reportedMs = 120_000L, nowMs = 1_000L + CastSeekHold.HOLD_MS))
    }

    @Test
    fun skipTargetsStayInsideTheMedia() {
        assertEquals(0L, castSkipTarget(4_000L, -15_000L, 60_000L))
        assertEquals(60_000L, castSkipTarget(55_000L, 15_000L, 60_000L))
        // Live streams report no duration: only the lower bound applies.
        assertEquals(75_000L, castSkipTarget(60_000L, 15_000L, 0L))
    }
}
