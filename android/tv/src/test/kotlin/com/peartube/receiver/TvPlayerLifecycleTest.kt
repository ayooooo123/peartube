package com.peartube.receiver

import com.peartube.app.BUFFERING_STALL_SEEK_GRACE_MS
import com.peartube.app.BUFFERING_STALL_STARTUP_MS
import com.peartube.app.BufferingStallTracker
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class TvPlayerLifecycleTest {
    /**
     * Simulates `NativePlayer` playback outcomes backed by per-handle suspension scopes
     * (matching `peartube-media`'s `AndroidPlayerScope`).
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
        lifecycle.onStreamOpened(101L)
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
        lifecycle.onStreamClosing()
        player.close(101L)
        assertEquals(0L, lifecycle.activeHandle)

        // 6. Open fresh stream 202 -> starts playing cleanly.
        player.open(202L)
        lifecycle.onStreamOpened(202L)
        assertFalse("fresh stream must not inherit userPaused", lifecycle.userPaused)
        assertTrue("fresh stream output must be active", player.isOutputActive(202L))
        assertTrue("fresh stream must actually start playing", player.isActuallyPlaying(202L))
    }

    @Test
    fun pauseThenSleepThenWakeThenPlayResumesPlayingCleanly() {
        val player = FakeNativePlayer()
        val lifecycle = TvPlayerLifecycle(player)

        player.open(101L)
        lifecycle.onStreamOpened(101L)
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
    fun newStreamAfterProcessDeathWhilePausedStartsPlaying() {
        // Process 1: play -> user pause -> Home/sleep -> OS kills process (no saved pause state).
        val process1Player = FakeNativePlayer()
        val process1Lifecycle = TvPlayerLifecycle(process1Player)
        process1Player.open(101L)
        process1Lifecycle.onStreamOpened(101L)
        process1Lifecycle.onUserPause()
        process1Lifecycle.onActivityStop()
        assertTrue(process1Lifecycle.userPaused)
        assertTrue(process1Lifecycle.suspendedByStop)

        // Process 2 starts fresh after process death: no persisted pause state exists, so a
        // newly opened stream starts playing immediately.
        val process2Player = FakeNativePlayer()
        val process2Lifecycle = TvPlayerLifecycle(process2Player)
        process2Player.open(202L)
        process2Lifecycle.onStreamOpened(202L)

        assertFalse("new process must not carry stale userPaused", process2Lifecycle.userPaused)
        assertFalse("new process must not carry stale suspendedByStop", process2Lifecycle.suspendedByStop)
        assertTrue("new stream output must be active after process death", process2Player.isOutputActive(202L))
        assertTrue("new stream must start playing after process death", process2Player.isActuallyPlaying(202L))
    }

    @Test
    fun activityDestroyWhilePausedDoesNotRestartDyingHandleAndRecreatedActivityStaysPaused() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 1L
        val firstActivity = TvPlayerLifecycle(player, sessionPause)

        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        assertFalse("onDestroy must not restart dying handle", player.log.contains("resume:101"))
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId)
        assertTrue("recreated Activity must stay paused", secondActivity.userPaused)
        assertTrue("recreated Activity output must be active", player.isOutputActive(202L))
        assertFalse("recreated Activity stream must not autoplay", player.isActuallyPlaying(202L))
        assertTrue("stall check must see paused state after recreation", secondActivity.isPlaybackPausedForStallCheck)

        secondActivity.onUserPlay()
        assertFalse("pressing Play after recreation clears userPaused", secondActivity.userPaused)
        assertTrue("pressing Play after recreation starts playback", player.isActuallyPlaying(202L))
    }

    @Test
    fun repeatedRecreationWhilePausedStaysPausedAndRecreationAfterPlayStartsPlaying() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 7L

        val firstActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId)
        assertTrue(secondActivity.userPaused)
        assertFalse(player.isActuallyPlaying(202L))
        secondActivity.onActivityStop()
        secondActivity.onActivityDestroy()
        secondActivity.onStreamClosing(clearSessionPause = false)
        player.close(202L)

        val thirdActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(303L)
        thirdActivity.onStreamOpened(303L, sessionId)
        assertTrue("double recreation must stay paused", thirdActivity.userPaused)
        assertFalse("double recreation must not autoplay", player.isActuallyPlaying(303L))

        thirdActivity.onUserPlay()
        assertTrue(player.isActuallyPlaying(303L))
        thirdActivity.onActivityStop()
        thirdActivity.onActivityDestroy()
        thirdActivity.onStreamClosing(clearSessionPause = false)
        player.close(303L)

        val fourthActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(404L)
        fourthActivity.onStreamOpened(404L, sessionId)
        assertFalse("recreation after Play must not stay paused", fourthActivity.userPaused)
        assertTrue("recreation after Play must play", player.isActuallyPlaying(404L))
    }

    @Test
    fun newSessionOrExplicitCloseAfterPauseStartsPlaying() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()

        val firstActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId = 1L)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        // Switching to a different playback session must clear the old pause and play.
        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId = 2L)
        assertFalse("new session must not inherit old session pause", secondActivity.userPaused)
        assertTrue("new session must start playing", player.isActuallyPlaying(202L))

        // Explicitly closing a paused session clears its retained pause even if reopened later.
        secondActivity.onUserPause()
        secondActivity.onStreamClosing(clearSessionPause = true)
        player.close(202L)

        player.open(303L)
        secondActivity.onStreamOpened(303L, sessionId = 2L)
        assertFalse("explicitly closed session must not reopen paused", secondActivity.userPaused)
        assertTrue("reopened stream after explicit close must play", player.isActuallyPlaying(303L))
    }

    @Test
    fun recreatedActivityOpenedWhileStoppedStaysPausedAfterStart() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 9L

        val firstActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        secondActivity.onActivityStop()
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId)
        assertTrue(secondActivity.userPaused)
        assertTrue(secondActivity.suspendedByStop)
        assertFalse(player.isOutputActive(202L))
        assertFalse(player.isActuallyPlaying(202L))

        secondActivity.onActivityStart()
        assertTrue("onStart restores output via resumePaused", player.isOutputActive(202L))
        assertFalse("recreated paused stream must stay paused after onStart", player.isActuallyPlaying(202L))
        assertTrue(secondActivity.userPaused)
        assertTrue(player.log.contains("resumePaused:202"))
    }

    @Test
    fun overlappingOldActivityTeardownDoesNotCorruptRecreatedSessionPause() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 11L

        val oldActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        oldActivity.onStreamOpened(101L, sessionId)
        oldActivity.onUserPause()

        // Replacement Activity opens the same session before old Activity finishes teardown.
        val newActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        newActivity.onStreamOpened(202L, sessionId)
        assertTrue(newActivity.userPaused)
        assertFalse(player.isActuallyPlaying(202L))

        // Late teardown on old Activity must neither suspend 202 nor wipe the session pause.
        oldActivity.onActivityStop()
        oldActivity.onActivityDestroy()
        oldActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        assertTrue("replacement output stays active", player.isOutputActive(202L))
        assertFalse("replacement stream stays paused", player.isActuallyPlaying(202L))
        assertTrue("retained pause stays intact for session", sessionPause.isPaused(sessionId))
    }

    @Test
    fun rapidConsecutiveLocalTogglesDeriveIntentFromLiveSessionPauseState() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 42L
        val lifecycle = TvPlayerLifecycle(player, sessionPause)

        player.open(101L)
        lifecycle.onStreamOpened(101L, sessionId)
        assertTrue(player.isActuallyPlaying(101L))
        assertFalse(sessionPause.isPaused(sessionId))

        // Rapid consecutive local toggles before any delayed snapshot refresh must alternate cleanly.
        assertFalse("first toggle must pause", lifecycle.onUserTogglePlayPause())
        assertTrue(sessionPause.isPaused(sessionId))
        assertTrue(lifecycle.userPaused)
        assertFalse(player.isActuallyPlaying(101L))

        assertTrue("immediate second toggle must resume instead of re-pausing", lifecycle.onUserTogglePlayPause())
        assertFalse(sessionPause.isPaused(sessionId))
        assertFalse(lifecycle.userPaused)
        assertTrue(player.isActuallyPlaying(101L))

        assertFalse("immediate third toggle must pause again", lifecycle.onUserTogglePlayPause())
        assertTrue(sessionPause.isPaused(sessionId))
        assertTrue(lifecycle.userPaused)
        assertFalse(player.isActuallyPlaying(101L))

        assertEquals(
            listOf("open:101", "pause:101", "play:101", "pause:101"),
            player.log,
        )

        // If TvModel clears session pause directly, the next toggle reads the live session state.
        sessionPause.setPaused(sessionId, false)
        assertFalse("toggle must derive intent from live TvPlaybackPauseState", lifecycle.onUserTogglePlayPause())
        assertTrue(sessionPause.isPaused(sessionId))
        assertFalse(player.isActuallyPlaying(101L))
    }

    @Test
    fun remotePlayDuringActivityHandoffClearsPausedStateBeforeRecreate() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 55L

        val firstActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId)
        firstActivity.onUserPause()
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)
        assertTrue("pause survives into Activity handoff", sessionPause.isPaused(sessionId))

        // Remote Play arrives while no Activity controller or snapshot is attached.
        var attachedCalls = 0
        val handled = TvRemotePlaybackHandoff.dispatchTransportAction(
            action = "play",
            hasAttachedVideo = false,
            activeVideoSessionId = sessionId,
            sessionPause = sessionPause,
            onAttachedPlay = { attachedCalls++ },
            onAttachedPause = { attachedCalls++ },
            onAttachedTogglePlay = { attachedCalls++ },
        )
        assertTrue("remote play during handoff must be handled by active video session", handled)
        assertEquals(0, attachedCalls)
        assertFalse("remote play during handoff must clear retained session pause", sessionPause.isPaused(sessionId))

        // Recreated Activity opens the same session and must start playing, not paused.
        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId)
        assertFalse("recreated Activity must open playing after handoff remote Play", secondActivity.userPaused)
        assertTrue("recreated Activity stream must play", player.isActuallyPlaying(202L))
        assertFalse(secondActivity.isPlaybackPausedForStallCheck)
    }

    @Test
    fun remotePauseToggleDuringHandoffAndMusicFallbackWhenNoVideoSession() {
        val player = FakeNativePlayer()
        val sessionPause = TvPlaybackPauseState()
        val sessionId = 66L

        val firstActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(101L)
        firstActivity.onStreamOpened(101L, sessionId)
        firstActivity.onActivityStop()
        firstActivity.onActivityDestroy()
        firstActivity.onStreamClosing(clearSessionPause = false)
        player.close(101L)

        // Remote Pause during handoff marks session paused so recreated Activity opens paused.
        assertTrue(
            TvRemotePlaybackHandoff.dispatchTransportAction(
                action = "pause",
                hasAttachedVideo = false,
                activeVideoSessionId = sessionId,
                sessionPause = sessionPause,
                onAttachedPlay = {},
                onAttachedPause = {},
                onAttachedTogglePlay = {},
            ),
        )
        val secondActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(202L)
        secondActivity.onStreamOpened(202L, sessionId)
        assertTrue(secondActivity.userPaused)
        assertFalse(player.isActuallyPlaying(202L))

        // Destroy again and send remote togglePlay during handoff -> clears pause -> reopens playing.
        secondActivity.onActivityStop()
        secondActivity.onActivityDestroy()
        secondActivity.onStreamClosing(clearSessionPause = false)
        player.close(202L)
        assertTrue(
            TvRemotePlaybackHandoff.dispatchTransportAction(
                action = "togglePlay",
                hasAttachedVideo = false,
                activeVideoSessionId = sessionId,
                sessionPause = sessionPause,
                onAttachedPlay = {},
                onAttachedPause = {},
                onAttachedTogglePlay = {},
            ),
        )
        val thirdActivity = TvPlayerLifecycle(player, sessionPause)
        player.open(303L)
        thirdActivity.onStreamOpened(303L, sessionId)
        assertFalse(thirdActivity.userPaused)
        assertTrue(player.isActuallyPlaying(303L))

        // With no active video session, remote transport falls through to music.
        assertFalse(
            TvRemotePlaybackHandoff.dispatchTransportAction(
                action = "play",
                hasAttachedVideo = false,
                activeVideoSessionId = null,
                sessionPause = sessionPause,
                onAttachedPlay = {},
                onAttachedPause = {},
                onAttachedTogglePlay = {},
            ),
        )

        // When a video controller is attached, dispatch invokes its live callbacks.
        val attached = mutableListOf<String>()
        assertTrue(
            TvRemotePlaybackHandoff.dispatchTransportAction(
                action = "togglePlay",
                hasAttachedVideo = true,
                activeVideoSessionId = sessionId,
                sessionPause = sessionPause,
                onAttachedPlay = { attached.add("play") },
                onAttachedPause = { attached.add("pause") },
                onAttachedTogglePlay = { attached.add("togglePlay") },
            ),
        )
        assertEquals(listOf("togglePlay"), attached)
    }

    @Test
    fun castPlayFollowedBySeekDuringActivityHandoffReopensPlaying() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-cast-handoff-play-seek-").toFile()
        try {
            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = object : EngineTransport {},
                autoRead = false,
            )
            val player = FakeNativePlayer()
            val sessionPause = TvPlaybackPauseState()
            val sessionId = 77L

            // Activity 1 opens Cast stream, pauses, and tears down for recreation.
            val firstActivity = TvPlayerLifecycle(player, sessionPause)
            player.open(101L)
            firstActivity.onStreamOpened(101L, sessionId)
            firstActivity.onUserPause()
            firstActivity.onActivityStop()
            firstActivity.onActivityDestroy()
            firstActivity.onStreamClosing(clearSessionPause = false)
            player.close(101L)
            assertTrue("pause survives into Cast Activity handoff", sessionPause.isPaused(sessionId))

            // While no Activity collector is attached, Play arrives followed by Seek.
            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", 1L).put("action", "play")),
            )
            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put(
                    "command",
                    JSONObject().put("seq", 2L).put("action", "seek").put("positionMs", 45_000L),
                ),
            )

            // Process-scoped ordered handoff consumes both commands in arrival order (Play is not overwritten by Seek).
            val delivered = mutableListOf<String>()
            session.commands.take(2).collect { cmd ->
                delivered.add("${cmd.action}:${cmd.seq}")
                TvCastCommandHandoff.handleCommand(
                    cmd = cmd,
                    lastHandledSeq = session.lastHandledSeq,
                    onUpdateLastHandledSeq = { session.lastHandledSeq = it },
                    onHandleCastMusic = { false },
                    onLoad = {},
                    hasAttachedCastVideo = false,
                    activeCastVideoSessionId = sessionId,
                    sessionPause = sessionPause,
                    onShowHud = {},
                    onAttachedPlay = {},
                    onAttachedPause = {},
                    onAttachedTogglePlay = {},
                    onAttachedSeek = {},
                    onAttachedSkip = {},
                    onAttachedSelectAudio = {},
                    onAttachedSelectSubtitle = {},
                    onAttachedStop = {},
                    onHandoffStop = {},
                )
            }

            assertEquals(listOf("play:1", "seek:2"), delivered)
            assertEquals(2L, session.lastHandledSeq)
            assertFalse("Play before Seek must clear retained pause", sessionPause.isPaused(sessionId))

            // Recreated Activity opens the same Cast session and must start playing, not paused.
            val secondActivity = TvPlayerLifecycle(player, sessionPause)
            player.open(202L)
            secondActivity.onStreamOpened(202L, sessionId)
            assertFalse("recreated Activity must open playing after Cast Play + Seek", secondActivity.userPaused)
            assertTrue("recreated Activity stream must play", player.isActuallyPlaying(202L))
            assertFalse(secondActivity.isPlaybackPausedForStallCheck)
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun castTwoRapidTogglesDuringActivityHandoffPreserveBothToggles() = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-cast-handoff-double-toggle-").toFile()
        try {
            val session = ReceiverWorkletSession(
                storeDir = tempDir,
                transport = object : EngineTransport {},
                autoRead = false,
            )
            val player = FakeNativePlayer()
            val sessionPause = TvPlaybackPauseState()
            val sessionId = 88L

            fun dispatchHandoff(cmd: TvCommand) {
                TvCastCommandHandoff.handleCommand(
                    cmd = cmd,
                    lastHandledSeq = session.lastHandledSeq,
                    onUpdateLastHandledSeq = { session.lastHandledSeq = it },
                    onHandleCastMusic = { false },
                    onLoad = {},
                    hasAttachedCastVideo = false,
                    activeCastVideoSessionId = sessionId,
                    sessionPause = sessionPause,
                    onShowHud = {},
                    onAttachedPlay = {},
                    onAttachedPause = {},
                    onAttachedTogglePlay = {},
                    onAttachedSeek = {},
                    onAttachedSkip = {},
                    onAttachedSelectAudio = {},
                    onAttachedSelectSubtitle = {},
                    onAttachedStop = {},
                    onHandoffStop = {},
                )
            }

            // 1. Starting from paused: two rapid Cast toggles during handoff -> paused -> playing -> paused.
            val firstActivity = TvPlayerLifecycle(player, sessionPause)
            player.open(101L)
            firstActivity.onStreamOpened(101L, sessionId)
            firstActivity.onUserPause()
            firstActivity.onActivityStop()
            firstActivity.onActivityDestroy()
            firstActivity.onStreamClosing(clearSessionPause = false)
            player.close(101L)
            assertTrue(sessionPause.isPaused(sessionId))

            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", 10L).put("action", "togglePlay")),
            )
            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", 11L).put("action", "togglePlay")),
            )

            val firstBurstSeqs = mutableListOf<Long>()
            session.commands.take(2).collect { cmd ->
                firstBurstSeqs.add(cmd.seq)
                dispatchHandoff(cmd)
            }
            assertEquals(listOf(10L, 11L), firstBurstSeqs)
            assertEquals(11L, session.lastHandledSeq)
            assertTrue("two toggles from paused must preserve both and stay paused", sessionPause.isPaused(sessionId))

            val secondActivity = TvPlayerLifecycle(player, sessionPause)
            player.open(202L)
            secondActivity.onStreamOpened(202L, sessionId)
            assertTrue(secondActivity.userPaused)
            assertFalse(player.isActuallyPlaying(202L))

            // 2. Starting from playing: two rapid Cast toggles during handoff -> playing -> paused -> playing.
            secondActivity.onUserPlay()
            assertTrue(player.isActuallyPlaying(202L))
            secondActivity.onActivityStop()
            secondActivity.onActivityDestroy()
            secondActivity.onStreamClosing(clearSessionPause = false)
            player.close(202L)
            assertFalse(sessionPause.isPaused(sessionId))

            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", 12L).put("action", "togglePlay")),
            )
            session.dispatchEvent(
                "receiverCommand",
                JSONObject().put("command", JSONObject().put("seq", 13L).put("action", "togglePlay")),
            )

            val secondBurstSeqs = mutableListOf<Long>()
            session.commands.take(2).collect { cmd ->
                secondBurstSeqs.add(cmd.seq)
                dispatchHandoff(cmd)
            }
            assertEquals(listOf(12L, 13L), secondBurstSeqs)
            assertEquals(13L, session.lastHandledSeq)
            assertFalse("two toggles from playing must preserve both and stay playing", sessionPause.isPaused(sessionId))

            val thirdActivity = TvPlayerLifecycle(player, sessionPause)
            player.open(303L)
            thirdActivity.onStreamOpened(303L, sessionId)
            assertFalse("recreated Activity must open playing after double toggle", thirdActivity.userPaused)
            assertTrue("recreated Activity stream must play after double toggle", player.isActuallyPlaying(303L))
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun overlappingActivityStopOnOldInstanceDoesNotSuspendReplacementActivity() {
        val player = FakeNativePlayer()
        val oldActivity = TvPlayerLifecycle(player)
        val newActivity = TvPlayerLifecycle(player)

        player.open(101L)
        oldActivity.onStreamOpened(101L)
        player.open(202L)
        newActivity.onStreamOpened(202L)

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
        lifecycle.onStreamOpened(101L)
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
        lifecycle.onStreamOpened(202L)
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
