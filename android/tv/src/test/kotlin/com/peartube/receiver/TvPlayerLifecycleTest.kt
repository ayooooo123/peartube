package com.peartube.receiver

import com.peartube.app.BUFFERING_STALL_SEEK_GRACE_MS
import com.peartube.app.BUFFERING_STALL_STARTUP_MS
import com.peartube.app.BufferingStallTracker
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvPlayerLifecycleTest {
    /**
     * Simulates `NativePlayer` playback outcomes backed by per-handle suspension scopes
     * (matching `peartube-media`'s `AndroidPlayerScope`).
     *
     * Opening a handle starts with `playing = true` and `suspended = false` (matching
     * `Player::open_inner`). Tests assert observable playback outcomes (`isOutputActive` and
     * `isActuallyPlaying`), not only which JNI calls occurred.
     */
    private class FakeNativePlayer : TvNativePlayerOps {
        private val openHandles = mutableSetOf<Long>()
        private val suspendedHandles = mutableSetOf<Long>()
        private val playingHandles = mutableSetOf<Long>()
        val log = mutableListOf<String>()

        fun open(handle: Long) {
            openHandles.add(handle)
            suspendedHandles.remove(handle)
            playingHandles.add(handle)
            log.add("open:$handle")
        }

        fun close(handle: Long) {
            openHandles.remove(handle)
            suspendedHandles.remove(handle)
            playingHandles.remove(handle)
            log.add("close:$handle")
        }

        fun isOutputActive(handle: Long): Boolean =
            handle in openHandles && handle !in suspendedHandles

        fun isActuallyPlaying(handle: Long): Boolean =
            isOutputActive(handle) && handle in playingHandles

        override fun pause(handle: Long) {
            playingHandles.remove(handle)
            log.add("pause:$handle")
        }

        override fun play(handle: Long) {
            if (handle in openHandles) {
                playingHandles.add(handle)
            }
            log.add("play:$handle")
        }

        override fun suspend(handle: Long) {
            playingHandles.remove(handle)
            if (handle in openHandles) {
                suspendedHandles.add(handle)
            }
            log.add("suspend:$handle")
        }

        override fun resume(handle: Long) {
            suspendedHandles.remove(handle)
            if (handle in openHandles) {
                playingHandles.add(handle)
            }
            log.add("resume:$handle")
        }

        override fun resumePaused(handle: Long) {
            suspendedHandles.remove(handle)
            playingHandles.remove(handle)
            log.add("resumePaused:$handle")
        }
    }

    @Test
    fun pauseThenHomeThenWakeThenBackThenNewStreamStartsFreshPlaybackAndKeepsPausedStreamPaused() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)

        // 1. Open first stream -> playback starts.
        player.open(101L)
        lifecycle.onStreamOpened(101L, sessionId = 1L)
        assertTrue("first stream starts playing", player.isActuallyPlaying(101L))

        // 2. User pauses playback -> output active, playback paused.
        lifecycle.onUserPause()
        assertTrue(lifecycle.userPaused)
        assertTrue(player.isOutputActive(101L))
        assertFalse("paused stream must not play", player.isActuallyPlaying(101L))

        // 3. Home / TV sleep -> onStop suspends handle 101.
        lifecycle.onActivityStop()
        assertFalse("stopped stream suspends output", player.isOutputActive(101L))
        assertFalse(player.isActuallyPlaying(101L))
        assertTrue(lifecycle.suspendedByStop)

        // 4. Wake -> onStart recovers output via resumePaused while keeping stream paused.
        lifecycle.onActivityStart()
        assertTrue("onStart must restore output even when userPaused", player.isOutputActive(101L))
        assertFalse("paused stream must stay paused after wake", player.isActuallyPlaying(101L))
        assertTrue(lifecycle.userPaused)
        assertFalse(lifecycle.suspendedByStop)

        // 5. Back -> closes stream 101 cleanly.
        lifecycle.onStreamClosing(preservePauseForRecreation = false)
        player.close(101L)
        assertEquals(0L, lifecycle.activeHandle)

        // 6. Open fresh stream 202 -> starts playing cleanly.
        player.open(202L)
        val startedPaused = lifecycle.onStreamOpened(202L, sessionId = 2L)
        assertFalse("fresh stream must not start paused", startedPaused)
        assertTrue("fresh stream output must be active", player.isOutputActive(202L))
        assertTrue("fresh stream must actually start playing", player.isActuallyPlaying(202L))
    }

    @Test
    fun pauseThenSleepThenWakeThenPlayResumesPlayingCleanly() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)

        player.open(101L)
        lifecycle.onStreamOpened(101L, sessionId = 1L)
        lifecycle.onUserPause()
        lifecycle.onActivityStop()
        assertFalse(player.isOutputActive(101L))

        lifecycle.onActivityStart()
        assertTrue(player.isOutputActive(101L))
        assertFalse("paused stream stays paused on wake", player.isActuallyPlaying(101L))

        lifecycle.onUserPlay()
        assertFalse(lifecycle.userPaused)
        assertTrue("pressing Play after wake resumes playback", player.isActuallyPlaying(101L))
    }

    @Test
    fun activityRecreationKeepsUserPauseWhenSameRetainedSessionReopens() {
        val player = FakeNativePlayer()
        val firstActivity = TvPlayerLifecycle(player)

        // Playing session 42, then user pauses before Activity relaunch.
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId = 42L)
        firstActivity.onUserPause()
        assertFalse(player.isActuallyPlaying(101L))

        // onStop -> onSaveInstanceState -> onDestroy -> Compose onDispose closeStream.
        firstActivity.onActivityStop()
        val savedPausedSession = firstActivity.pausedSessionIdForRecreation()
        assertEquals(42L, savedPausedSession)
        val retainedOnDestroy = firstActivity.onActivityDestroy(preservePause = true)
        assertEquals(42L, retainedOnDestroy)
        assertFalse("onDestroy must not restart dying handle", player.log.contains("resume:101"))
        val retainedOnDispose = firstActivity.onStreamClosing(preservePauseForRecreation = true)
        assertEquals(42L, retainedOnDispose)
        player.close(101L)

        // Recreated Activity restores retained paused session and reopens same session 42.
        // Calling onStreamClosing() before a handle is active must not wipe restored pause state.
        val secondActivity = TvPlayerLifecycle(player)
        secondActivity.restoreRetainedPausedSession(savedPausedSession)
        secondActivity.onStreamClosing(preservePauseForRecreation = false, clearRetainedPause = false)
        player.open(202L)
        val startedPaused = secondActivity.onStreamOpened(202L, sessionId = 42L)

        assertTrue("reopened retained session must report startedPaused", startedPaused)
        assertTrue("recreated Activity must preserve userPaused", secondActivity.userPaused)
        assertTrue("recreated stream output must be active", player.isOutputActive(202L))
        assertFalse(
            "paused retained session must stay paused after Activity recreation",
            player.isActuallyPlaying(202L),
        )

        // Pressing Play on the recreated Activity resumes playback.
        secondActivity.onUserPlay()
        assertFalse(secondActivity.userPaused)
        assertTrue(player.isActuallyPlaying(202L))
    }

    @Test
    fun activityRecreationStartsPlayingWhenRetainedSessionWasPlayingOrDifferentSessionOpens() {
        val player = FakeNativePlayer()

        // Case 1: session 42 was playing before recreation -> resumes playing.
        val playingActivity = TvPlayerLifecycle(player)
        player.open(101L)
        playingActivity.onStreamOpened(101L, sessionId = 42L)
        playingActivity.onActivityStop()
        val savedPlaying = playingActivity.onActivityDestroy(preservePause = true)
        assertEquals(0L, savedPlaying)
        playingActivity.onStreamClosing(preservePauseForRecreation = true)
        player.close(101L)

        val recreatedPlaying = TvPlayerLifecycle(player)
        recreatedPlaying.restoreRetainedPausedSession(savedPlaying)
        player.open(202L)
        val startedPaused1 = recreatedPlaying.onStreamOpened(202L, sessionId = 42L)
        assertFalse(startedPaused1)
        assertTrue("playing session resumes playing after recreation", player.isActuallyPlaying(202L))
        recreatedPlaying.onStreamClosing(preservePauseForRecreation = false)
        player.close(202L)

        // Case 2: paused session 42 was saved, but a different fresh session 99 opens -> starts playing.
        val recreatedNewStream = TvPlayerLifecycle(player)
        recreatedNewStream.restoreRetainedPausedSession(42L)
        player.open(303L)
        val startedPaused2 = recreatedNewStream.onStreamOpened(303L, sessionId = 99L)
        assertFalse(startedPaused2)
        assertTrue("different fresh session must start playing", player.isActuallyPlaying(303L))
    }

    @Test
    fun overlappingActivityStopOnOldInstanceDoesNotSuspendReplacementActivity() {
        val player = FakeNativePlayer()
        val oldActivity = TvPlayerLifecycle(player)
        val newActivity = TvPlayerLifecycle(player)

        player.open(101L)
        oldActivity.onStreamOpened(101L, sessionId = 1L)
        player.open(202L)
        newActivity.onStreamOpened(202L, sessionId = 2L)

        // Old Activity receives late onStop after new Activity already opened handle 202.
        oldActivity.onActivityStop()
        assertFalse(player.isOutputActive(101L))
        assertTrue("replacement Activity stream must keep playing", player.isActuallyPlaying(202L))
        assertFalse(newActivity.suspendedByStop)
    }

    @Test
    fun remotePlayWhileStoppedDefersResumeUntilActivityStart() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)

        player.open(101L)
        lifecycle.onStreamOpened(101L, sessionId = 1L)
        lifecycle.onUserPause()
        lifecycle.onActivityStop()
        assertFalse(player.isOutputActive(101L))
        assertTrue(lifecycle.activityStopped)

        // Remote play while Activity is stopped clears userPaused but must not resume in background.
        lifecycle.onUserPlay()
        assertFalse(lifecycle.userPaused)
        assertFalse("output must stay suspended while Activity is stopped", player.isOutputActive(101L))
        assertFalse("must not start playing with no surface", player.isActuallyPlaying(101L))
        assertTrue(lifecycle.isPlaybackPausedForStallCheck)

        // Returning to foreground resumes and starts playback.
        lifecycle.onActivityStart()
        assertFalse(lifecycle.activityStopped)
        assertTrue("playback starts once Activity returns to foreground", player.isActuallyPlaying(101L))
    }

    @Test
    fun streamOpenedWhileStoppedSuspendsUntilActivityStart() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)

        lifecycle.onActivityStop()
        player.open(202L)
        lifecycle.onStreamOpened(202L, sessionId = 2L)
        assertFalse("stream opened while stopped must immediately suspend", player.isOutputActive(202L))
        assertFalse(player.isActuallyPlaying(202L))
        assertTrue(lifecycle.suspendedByStop)
        assertTrue(lifecycle.isPlaybackPausedForStallCheck)

        lifecycle.onActivityStart()
        assertTrue("stream starts playing once Activity starts", player.isActuallyPlaying(202L))
        assertFalse(lifecycle.suspendedByStop)
    }

    @Test
    fun stoppedDuringStartupBufferingDoesNotTriggerBackgroundStallRecovery() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)
        player.open(101L)
        lifecycle.onStreamOpened(101L, sessionId = 1L)
        lifecycle.onActivityStop()
        assertTrue(lifecycle.isPlaybackPausedForStallCheck)

        val tracker = BufferingStallTracker()
        var now = 1_000L
        while (now <= 1_000L + BUFFERING_STALL_STARTUP_MS + 10_000L) {
            val reason = TvPlayerLifecycle.sampleBufferingStall(
                nowMs = now,
                pendingSeekMs = 1_963_000L,
                durationMs = null,
                quickSeekTargetMs = null,
                buffering = true,
                positionMs = 0L,
                paused = lifecycle.isPlaybackPausedForStallCheck,
                ended = false,
                canAutoMigrateOnStall = true,
                stallTracker = tracker,
            ) { _ -> }
            assertNull("stall tracker must not fire while stopped in background", reason)
            now += 250L
        }
    }

    @Test
    fun startupStallTrackerStillFiresOnResumedTitleBeforeDurationArrives() {
        val tracker = BufferingStallTracker()
        var pendingSeekMs: Long? = 1_963_000L // 32:43 resume position
        var issuedSeek: Long? = null

        var stallReason: String? = null
        var now = 1_000L
        while (now <= 1_000L + BUFFERING_STALL_STARTUP_MS + 250L) {
            stallReason = TvPlayerLifecycle.sampleBufferingStall(
                nowMs = now,
                pendingSeekMs = pendingSeekMs,
                durationMs = null, // stuck before container duration arrives
                quickSeekTargetMs = null,
                buffering = true,
                positionMs = 0L,
                paused = false,
                ended = false,
                canAutoMigrateOnStall = true,
                stallTracker = tracker,
            ) { target ->
                pendingSeekMs = null
                issuedSeek = target
            }
            if (stallReason != null) break
            now += 250L
        }

        assertNull("seek must not be issued before duration arrives", issuedSeek)
        val reason = requireNotNull(stallReason) { "startup stall recovery must fire on resumed titles" }
        assertTrue(reason.contains("waiting to start", ignoreCase = true))
    }

    @Test
    fun lateDurationJustBeforeStartupDeadlineStillGetsFullSeekGrace() {
        val tracker = BufferingStallTracker()
        var pendingSeekMs: Long? = 1_963_000L
        var issuedSeek: Long? = null
        val startMs = 1_000L
        val durationArrivalMs = startMs + BUFFERING_STALL_STARTUP_MS - 250L

        // Startup buffering right up to 250ms before the 18s startup deadline.
        var now = startMs
        while (now < durationArrivalMs) {
            assertNull(
                TvPlayerLifecycle.sampleBufferingStall(
                    nowMs = now,
                    pendingSeekMs = pendingSeekMs,
                    durationMs = null,
                    quickSeekTargetMs = null,
                    buffering = true,
                    positionMs = 0L,
                    paused = false,
                    ended = false,
                    canAutoMigrateOnStall = true,
                    stallTracker = tracker,
                ) { target ->
                    pendingSeekMs = null
                    issuedSeek = target
                },
            )
            now += 250L
        }
        assertNull(issuedSeek)

        // Duration arrives at deadline - 250ms -> issues seek and resets buffering timer with seek grace.
        assertNull(
            TvPlayerLifecycle.sampleBufferingStall(
                nowMs = durationArrivalMs,
                pendingSeekMs = pendingSeekMs,
                durationMs = 7_200_000L,
                quickSeekTargetMs = null,
                buffering = true,
                positionMs = 0L,
                paused = false,
                ended = false,
                canAutoMigrateOnStall = true,
                stallTracker = tracker,
            ) { target ->
                pendingSeekMs = null
                issuedSeek = target
            },
        )
        assertEquals(1_963_000L, issuedSeek)
        assertNull(pendingSeekMs)

        // Buffering across the entire seek grace window must not false-trigger.
        var graceTick = durationArrivalMs + 250L
        while (graceTick < durationArrivalMs + BUFFERING_STALL_SEEK_GRACE_MS) {
            assertNull(
                "buffering during seek grace at $graceTick must not trigger stall",
                TvPlayerLifecycle.sampleBufferingStall(
                    nowMs = graceTick,
                    pendingSeekMs = pendingSeekMs,
                    durationMs = 7_200_000L,
                    quickSeekTargetMs = null,
                    buffering = true,
                    positionMs = 0L,
                    paused = false,
                    ended = false,
                    canAutoMigrateOnStall = true,
                    stallTracker = tracker,
                ) { _ -> },
            )
            graceTick += 250L
        }
    }
}
