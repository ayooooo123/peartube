package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ResumeSeekControllerTest {
    @Test
    fun retriesSeekWhenEarlySeekDropsAndPlayerRestartsAtZero() {
        val ctrl = ResumeSeekController(targetPositionMs = 600_000L)
        assertTrue(ctrl.shouldPreserveResumeProgress)

        // Duration starts as 0 (or null) before headers finish: must NOT clamp to 0 or fire early.
        assertNull(ctrl.onSample(nowMs = 1_000L, positionMs = 0L, durationMs = 0L, buffering = true))
        assertTrue(ctrl.shouldPreserveResumeProgress)

        // Duration arrives -> issues first seek to 600s, still preserving resume progress until it lands.
        assertEquals(600_000L, ctrl.onSample(nowMs = 1_250L, positionMs = 0L, durationMs = 1_800_000L, buffering = true))
        assertTrue(ctrl.shouldPreserveResumeProgress)

        // Player drops early seek and plays from 0:00 -> after retry delay, re-issues seek to 600s!
        assertNull(ctrl.onSample(nowMs = 2_000L, positionMs = 500L, durationMs = 1_800_000L, buffering = false))
        assertEquals(600_000L, ctrl.onSample(nowMs = 2_800L, positionMs = 1_300L, durationMs = 1_800_000L, buffering = false))
        assertTrue(ctrl.shouldPreserveResumeProgress)

        // Second seek lands near 600s -> completes cleanly and allows normal progress tracking.
        assertNull(ctrl.onSample(nowMs = 3_200L, positionMs = 598_500L, durationMs = 1_800_000L, buffering = false))
        assertFalse(ctrl.shouldPreserveResumeProgress)
    }

    @Test
    fun resumesUnboundedHlsStreamWithoutDurationOncePlaybackAdvances() {
        val ctrl = ResumeSeekController(targetPositionMs = 180_000L)
        assertNull(ctrl.onSample(nowMs = 1_000L, positionMs = 0L, durationMs = null, buffering = true))
        assertEquals(180_000L, ctrl.onSample(nowMs = 1_500L, positionMs = 250L, durationMs = null, buffering = false))
        assertNull(ctrl.onSample(nowMs = 2_200L, positionMs = 179_000L, durationMs = null, buffering = false))
        assertFalse(ctrl.shouldPreserveResumeProgress)
    }

    @Test
    fun manualUserSeekCancelsPendingAutoResume() {
        val ctrl = ResumeSeekController(targetPositionMs = 300_000L)
        assertTrue(ctrl.shouldPreserveResumeProgress)
        ctrl.notifyUserSeek()
        assertFalse(ctrl.shouldPreserveResumeProgress)
        assertNull(ctrl.onSample(nowMs = 2_000L, positionMs = 5_000L, durationMs = 900_000L, buffering = false))
    }

    @Test
    fun bufferingStallRetriesSingleSourceDiscoverStreamWhenNoFallbackExists() {
        val action = nextStreamRecoveryAction(
            error = "Playback stalled while buffering (12s)",
            isExternal = true,
            retryAttempt = 0,
            fallbackAttempt = 0,
            fallbackCandidates = emptyList(),
            triedCandidateIds = emptySet(),
            searchedForFallbacks = true,
            hasSearchTarget = false,
            stalledProvider = "youtube",
        )
        assertEquals(StreamRecoveryAction.RetryCurrent(attempt = 1, maxAttempts = 2, delayMs = 1_200L), action)
    }

    @Test
    fun discoverStallTrackerToleratesNormalBufferingAndTriggersOnTrueStall() {
        val tracker = discoverBufferingStallTracker()
        // Establish playback first.
        assertNull(tracker.onSample(nowMs = 1_000L, buffering = false, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        // Normal 20s VPN/YouTube buffering must NOT tear down the player.
        assertNull(tracker.onSample(nowMs = 2_000L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        assertNull(tracker.onSample(nowMs = 22_000L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false))
        // True 45s+ dead stall triggers recovery.
        val reason = tracker.onSample(nowMs = 47_500L, buffering = true, positionMs = 5_000L, paused = false, seeking = false, ended = false)
        assertTrue(reason != null && reason.contains("stalled"))
    }

    @Test
    fun resumeSeekControllerBoundsIndefiniteBufferingOnFirstAttempt() {
        val ctrl = ResumeSeekController(targetPositionMs = 300_000L, maxBufferingWaitMs = 25_000L)
        assertEquals(300_000L, ctrl.onSample(nowMs = 1_000L, positionMs = 0L, durationMs = 900_000L, buffering = true))
        assertTrue(ctrl.shouldPreserveResumeProgress)
        assertNull(ctrl.onSample(nowMs = 20_000L, positionMs = 0L, durationMs = 900_000L, buffering = true))
        assertTrue(ctrl.shouldPreserveResumeProgress)
        assertNull(ctrl.onSample(nowMs = 26_000L, positionMs = 0L, durationMs = 900_000L, buffering = true))
        assertFalse(ctrl.shouldPreserveResumeProgress)
    }
}
