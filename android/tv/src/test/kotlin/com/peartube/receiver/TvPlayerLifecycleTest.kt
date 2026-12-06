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
     * Models per-handle suspension state (matching `peartube-media`'s `AndroidPlayerScope`),
     * plus an explicit action log to verify exact JNI call order and zero audio blips on wake.
     */
    private class FakeScopedBackendOps : TvNativePlayerOps {
        private val suspendedHandles = mutableSetOf<Long>()
        private val playingHandles = mutableSetOf<Long>()
        val log = mutableListOf<String>()

        fun isSuspended(handle: Long): Boolean = handle in suspendedHandles
        fun isPlaying(handle: Long): Boolean = handle in playingHandles

        override fun pause(handle: Long) {
            playingHandles.remove(handle)
            log.add("pause:$handle")
        }

        override fun play(handle: Long) {
            playingHandles.add(handle)
            log.add("play:$handle")
        }

        override fun suspend(handle: Long) {
            playingHandles.remove(handle)
            suspendedHandles.add(handle)
            log.add("suspend:$handle")
        }

        override fun resume(handle: Long) {
            suspendedHandles.remove(handle)
            playingHandles.add(handle)
            log.add("resume:$handle")
        }

        override fun resumePaused(handle: Long) {
            suspendedHandles.remove(handle)
            log.add("resumePaused:$handle")
        }
    }

    @Test
    fun pauseThenHomeThenWakeThenBackThenNewStreamUsesResumePausedAndNeverWedges() {
        val ops = FakeScopedBackendOps()
        val lifecycle = TvPlayerLifecycle(ops)

        // 1. Open first stream.
        lifecycle.onStreamOpened(101L)
        assertFalse(ops.isSuspended(101L))

        // 2. User pauses playback.
        lifecycle.onUserPause()
        assertTrue(lifecycle.userPaused)
        assertFalse(ops.isPlaying(101L))

        // 3. User presses Home or TV sleeps -> onStop suspends active player.
        lifecycle.onActivityStop()
        assertTrue(ops.isSuspended(101L))
        assertTrue(lifecycle.suspendedByStop)

        // 4. TV wakes -> onStart calls resumePaused so surfaces recover without unpausing audio.
        lifecycle.onActivityStart()
        assertFalse("onStart must unsuspend handle even when userPaused", ops.isSuspended(101L))
        assertFalse(lifecycle.suspendedByStop)
        assertTrue("userPaused must stay true across wake", lifecycle.userPaused)
        assertFalse("resumePaused must never start playback while userPaused", ops.isPlaying(101L))
        assertTrue(ops.log.contains("resumePaused:101"))
        assertFalse("resume(101) must not fire when userPaused", ops.log.contains("resume:101"))

        // 5. User presses Back -> closes first stream.
        lifecycle.onStreamClosing()
        assertEquals(0L, lifecycle.activeHandle)

        // 6. User opens a new stream -> unsuspended and ready to play.
        lifecycle.onStreamOpened(202L)
        assertEquals(202L, lifecycle.activeHandle)
        assertFalse(ops.isSuspended(202L))
        assertFalse(lifecycle.userPaused)
    }

    @Test
    fun pauseThenSleepThenWakeThenPlayResumesPlayingCleanly() {
        val ops = FakeScopedBackendOps()
        val lifecycle = TvPlayerLifecycle(ops)

        lifecycle.onStreamOpened(101L)
        lifecycle.onUserPause()
        lifecycle.onActivityStop()
        assertTrue(ops.isSuspended(101L))

        lifecycle.onActivityStart()
        assertFalse(ops.isSuspended(101L))
        assertFalse(ops.isPlaying(101L))

        lifecycle.onUserPlay()
        assertFalse(lifecycle.userPaused)
        assertFalse(ops.isSuspended(101L))
        assertTrue(ops.isPlaying(101L))
    }

    @Test
    fun activityRelaunchDoesNotResumeDyingHandleAgainstDestroyedHost() {
        val ops = FakeScopedBackendOps()
        val firstActivityLifecycle = TvPlayerLifecycle(ops)

        firstActivityLifecycle.onStreamOpened(101L)
        firstActivityLifecycle.onActivityStop()
        assertTrue(ops.isSuspended(101L))

        // onDestroy clears tracking without restarting playback on a handle about to be closed.
        firstActivityLifecycle.onActivityDestroy()
        assertEquals(0L, firstActivityLifecycle.activeHandle)
        assertFalse(firstActivityLifecycle.suspendedByStop)
        assertFalse(ops.log.contains("resume:101"))
        assertFalse(ops.log.contains("resumePaused:101"))

        // Compose onDispose calls onStreamClosing afterward.
        firstActivityLifecycle.onStreamClosing()
        assertFalse(ops.log.contains("resume:101"))

        // New recreated Activity opens a fresh handle; scoped backend leaves it unsuspended.
        val secondActivityLifecycle = TvPlayerLifecycle(ops)
        secondActivityLifecycle.onStreamOpened(202L)
        assertFalse(ops.isSuspended(202L))
        assertEquals(202L, secondActivityLifecycle.activeHandle)
    }

    @Test
    fun overlappingActivityStopOnOldInstanceDoesNotSuspendReplacementActivity() {
        val ops = FakeScopedBackendOps()
        val oldActivity = TvPlayerLifecycle(ops)
        val newActivity = TvPlayerLifecycle(ops)

        oldActivity.onStreamOpened(101L)
        newActivity.onStreamOpened(202L)

        // Old Activity receives late onStop after new Activity already opened handle 202.
        oldActivity.onActivityStop()
        assertTrue(ops.isSuspended(101L))
        assertFalse(ops.isSuspended(202L))
        assertFalse(newActivity.suspendedByStop)
    }

    @Test
    fun remotePlayWhileStoppedDefersResumeUntilActivityStart() {
        val ops = FakeScopedBackendOps()
        val lifecycle = TvPlayerLifecycle(ops)

        lifecycle.onStreamOpened(101L)
        lifecycle.onUserPause()
        lifecycle.onActivityStop()
        assertTrue(ops.isSuspended(101L))
        assertTrue(lifecycle.activityStopped)

        // Remote play while Activity is stopped clears userPaused but must not resume in background.
        lifecycle.onUserPlay()
        assertFalse(lifecycle.userPaused)
        assertTrue("handle must stay suspended while Activity is stopped", ops.isSuspended(101L))
        assertFalse("must not start playing with no surface", ops.isPlaying(101L))
        assertTrue(lifecycle.isPlaybackPausedForStallCheck)

        // Returning to foreground resumes and starts playback.
        lifecycle.onActivityStart()
        assertFalse(lifecycle.activityStopped)
        assertFalse(ops.isSuspended(101L))
        assertTrue(ops.isPlaying(101L))
    }

    @Test
    fun streamOpenedWhileStoppedSuspendsUntilActivityStart() {
        val ops = FakeScopedBackendOps()
        val lifecycle = TvPlayerLifecycle(ops)

        lifecycle.onActivityStop()
        lifecycle.onStreamOpened(202L)
        assertTrue("stream opened while stopped must immediately suspend", ops.isSuspended(202L))
        assertTrue(lifecycle.suspendedByStop)
        assertTrue(lifecycle.isPlaybackPausedForStallCheck)

        lifecycle.onActivityStart()
        assertFalse(ops.isSuspended(202L))
        assertTrue(ops.isPlaying(202L))
        assertFalse(lifecycle.suspendedByStop)
    }

    @Test
    fun stoppedDuringStartupBufferingDoesNotTriggerBackgroundStallRecovery() {
        val ops = FakeScopedBackendOps()
        val lifecycle = TvPlayerLifecycle(ops)
        lifecycle.onStreamOpened(101L)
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
