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
     * (matching `peartube-media`'s `AndroidPlayerScope`) and native `startPaused` open.
     *
     * Tracks `everPlayedHandles` so tests prove a restored paused session NEVER autoplays
     * even transiently before pause applies.
     */
    private class FakeNativePlayer : TvNativePlayerOps {
        private val openHandles = mutableSetOf<Long>()
        private val suspendedHandles = mutableSetOf<Long>()
        private val playingHandles = mutableSetOf<Long>()
        private val everPlayedHandles = mutableSetOf<Long>()
        val log = mutableListOf<String>()

        fun open(handle: Long, startPaused: Boolean = false) {
            openHandles.add(handle)
            suspendedHandles.remove(handle)
            if (startPaused) {
                playingHandles.remove(handle)
            } else {
                playingHandles.add(handle)
                everPlayedHandles.add(handle)
            }
            log.add("open:$handle:paused=$startPaused")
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

        fun wasEverPlaying(handle: Long): Boolean = handle in everPlayedHandles

        override fun pause(handle: Long) {
            playingHandles.remove(handle)
            log.add("pause:$handle")
        }

        override fun play(handle: Long) {
            if (handle in openHandles) {
                playingHandles.add(handle)
                if (handle !in suspendedHandles) {
                    everPlayedHandles.add(handle)
                }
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
                everPlayedHandles.add(handle)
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
        val startPaused1 = lifecycle.shouldOpenPaused(1L)
        assertFalse(startPaused1)
        player.open(101L, startPaused = startPaused1)
        lifecycle.onStreamOpened(101L, sessionId = 1L, openedPaused = startPaused1)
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
        lifecycle.onStreamClosing(preserveIntentForRecreation = false, clearRetainedIntent = true)
        player.close(101L)
        assertEquals(0L, lifecycle.activeHandle)

        // 6. Open fresh stream 202 -> starts playing cleanly.
        val startPaused2 = lifecycle.shouldOpenPaused(2L)
        assertFalse("fresh stream must not start paused", startPaused2)
        player.open(202L, startPaused = startPaused2)
        lifecycle.onStreamOpened(202L, sessionId = 2L, openedPaused = startPaused2)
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
    fun activityRecreationOpensPausedSessionWithStartPausedAndNeverAutoplays() {
        val player = FakeNativePlayer()
        var appIntent: TvSessionPauseIntent? = null
        val firstActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })

        // Playing session 42, then user pauses before Activity relaunch.
        player.open(101L, startPaused = false)
        firstActivity.onStreamOpened(101L, sessionId = 42L, openedPaused = false)
        firstActivity.onUserPause()
        assertFalse(player.isActuallyPlaying(101L))

        // onStop -> onSaveInstanceState -> onDestroy -> Compose onDispose closeStream.
        firstActivity.onActivityStop()
        val savedIntent = firstActivity.intentForSaveInstanceState()
        assertEquals(42L, savedIntent?.sessionId)
        assertEquals(true, savedIntent?.paused)
        firstActivity.onActivityDestroy(preserveIntent = true)
        assertFalse("onDestroy must not restart dying handle", player.log.contains("resume:101"))
        firstActivity.onStreamClosing(preserveIntentForRecreation = true)
        player.close(101L)

        // Recreated Activity restores retained intent and queries shouldOpenPaused BEFORE native open.
        val secondActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        secondActivity.restoreRetainedIntent(savedIntent = savedIntent, appIntent = appIntent)
        // Calling onStreamClosing() before a handle is active must not wipe restored intent.
        secondActivity.onStreamClosing(preserveIntentForRecreation = false, clearRetainedIntent = false)

        val startPaused = secondActivity.shouldOpenPaused(42L)
        assertTrue("reopened paused session must open natively paused", startPaused)
        player.open(202L, startPaused = startPaused)
        secondActivity.onStreamOpened(202L, sessionId = 42L, openedPaused = startPaused)

        assertTrue("recreated Activity must preserve userPaused", secondActivity.userPaused)
        assertTrue("recreated stream output must be active", player.isOutputActive(202L))
        assertFalse("recreated paused stream must not be playing", player.isActuallyPlaying(202L))
        assertFalse(
            "recreated paused stream must NEVER have autoplayed before pause applied",
            player.wasEverPlaying(202L),
        )

        // Pressing Play on the recreated Activity resumes playback.
        secondActivity.onUserPlay()
        assertFalse(secondActivity.userPaused)
        assertTrue(player.isActuallyPlaying(202L))
    }

    @Test
    fun laterRemotePlayWhileStoppedBeatsOlderSavedPauseAcrossRecreation() {
        val player = FakeNativePlayer()
        var appIntent: TvSessionPauseIntent? = null
        val firstActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })

        // 1. User pauses session 42, TV stops, Android snapshots savedInstanceState (paused=true, seq=N).
        player.open(101L, startPaused = false)
        firstActivity.onStreamOpened(101L, sessionId = 42L, openedPaused = false)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        val olderSavedPause = firstActivity.intentForSaveInstanceState()
        assertEquals(true, olderSavedPause?.paused)

        // 2. While stopped (AFTER onSaveInstanceState), a remote Play command arrives (paused=false, seq=N+1).
        firstActivity.onUserPlay()
        val newerAppPlay = appIntent
        assertEquals(false, newerAppPlay?.paused)
        assertTrue(
            "newer remote Play must have strictly higher sequence than older saved Pause",
            (newerAppPlay?.sequence ?: 0L) > (olderSavedPause?.sequence ?: 0L),
        )
        assertFalse("remote Play while stopped must stay suspended until foreground", player.isActuallyPlaying(101L))

        // 3. Activity destroys and recreates with stale savedInstanceState vs newer process-wide appIntent.
        firstActivity.onActivityDestroy(preserveIntent = true)
        firstActivity.onStreamClosing(preserveIntentForRecreation = true)
        player.close(101L)

        val secondActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        secondActivity.restoreRetainedIntent(savedIntent = olderSavedPause, appIntent = appIntent)

        val startPaused = secondActivity.shouldOpenPaused(42L)
        assertFalse("newer remote Play must beat older saved Pause", startPaused)
        player.open(202L, startPaused = startPaused)
        secondActivity.onStreamOpened(202L, sessionId = 42L, openedPaused = startPaused)
        assertFalse(secondActivity.userPaused)
        assertTrue("recreated session must start playing when remote Play was latest", player.isActuallyPlaying(202L))
    }

    @Test
    fun laterRemotePauseWhileStoppedBeatsOlderSavedPlayAcrossRecreation() {
        val player = FakeNativePlayer()
        var appIntent: TvSessionPauseIntent? = null
        val firstActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })

        // 1. Session 42 is playing, TV stops, Android snapshots savedInstanceState (paused=false, seq=N).
        player.open(101L, startPaused = false)
        firstActivity.onStreamOpened(101L, sessionId = 42L, openedPaused = false)
        firstActivity.onActivityStop()
        val olderSavedPlay = firstActivity.intentForSaveInstanceState()
        assertEquals(false, olderSavedPlay?.paused)

        // 2. While stopped, a remote Pause command arrives (paused=true, seq=N+1).
        firstActivity.onUserPause()
        val newerAppPause = appIntent
        assertEquals(true, newerAppPause?.paused)
        assertTrue((newerAppPause?.sequence ?: 0L) > (olderSavedPlay?.sequence ?: 0L))

        // 3. Activity recreates -> newer remote Pause wins and stream opens natively paused.
        firstActivity.onActivityDestroy(preserveIntent = true)
        firstActivity.onStreamClosing(preserveIntentForRecreation = true)
        player.close(101L)

        val secondActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        secondActivity.restoreRetainedIntent(savedIntent = olderSavedPlay, appIntent = appIntent)

        val startPaused = secondActivity.shouldOpenPaused(42L)
        assertTrue("newer remote Pause must beat older saved Play", startPaused)
        player.open(202L, startPaused = startPaused)
        secondActivity.onStreamOpened(202L, sessionId = 42L, openedPaused = startPaused)
        assertTrue(secondActivity.userPaused)
        assertFalse(player.wasEverPlaying(202L))
        assertFalse(player.isActuallyPlaying(202L))
    }

    @Test
    fun activityRecreationStartsPlayingWhenRetainedSessionWasPlayingOrDifferentSessionOpens() {
        val player = FakeNativePlayer()
        var appIntent: TvSessionPauseIntent? = null

        // Case 1: session 42 was playing before recreation -> resumes playing.
        val playingActivity = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        player.open(101L, startPaused = false)
        playingActivity.onStreamOpened(101L, sessionId = 42L, openedPaused = false)
        playingActivity.onActivityStop()
        val savedPlaying = playingActivity.intentForSaveInstanceState()
        playingActivity.onActivityDestroy(preserveIntent = true)
        playingActivity.onStreamClosing(preserveIntentForRecreation = true)
        player.close(101L)

        val recreatedPlaying = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        recreatedPlaying.restoreRetainedIntent(savedIntent = savedPlaying, appIntent = appIntent)
        val startPaused1 = recreatedPlaying.shouldOpenPaused(42L)
        assertFalse(startPaused1)
        player.open(202L, startPaused = startPaused1)
        recreatedPlaying.onStreamOpened(202L, sessionId = 42L, openedPaused = startPaused1)
        assertTrue("playing session resumes playing after recreation", player.isActuallyPlaying(202L))
        recreatedPlaying.onStreamClosing(preserveIntentForRecreation = false, clearRetainedIntent = true)
        player.close(202L)

        // Case 2: paused session 42 was saved, but a different fresh session 99 opens -> starts playing.
        val recreatedNewStream = TvPlayerLifecycle(player, onIntentUpdated = { appIntent = it })
        recreatedNewStream.restoreRetainedIntent(
            savedIntent = TvSessionPauseIntent(sessionId = 42L, paused = true, sequence = TvPlayerLifecycle.nextIntentSequence()),
            appIntent = null,
        )
        val startPaused2 = recreatedNewStream.shouldOpenPaused(99L)
        assertFalse(startPaused2)
        player.open(303L, startPaused = startPaused2)
        recreatedNewStream.onStreamOpened(303L, sessionId = 99L, openedPaused = startPaused2)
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
