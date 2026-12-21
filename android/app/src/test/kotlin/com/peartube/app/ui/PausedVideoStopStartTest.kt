package com.peartube.app.ui

import android.app.Application
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.key
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import com.peartube.app.ActiveVideo
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.MediaAction
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.VideoDisplayMode
import com.peartube.app.VideoQueueItem
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.util.concurrent.atomic.AtomicLong

/**
 * The phone player across ON_STOP and ON_START (screen lock, app switch, return), and the lockscreen, headset and
 * notification controls while the app is away. The real VideoSessionHost, its lifecycle observer and its media-control
 * bridge run; only the JNI boundary and the offline worker are shadowed.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class,
    shadows = [ShadowNoEngineBridge::class, PausedVideoStopStartTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"])
class PausedVideoStopStartTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup()
    private val activity = controller.get()
    private val host = PlayerHost(activity)
    private val model = AppModel(activity.application)
    private val video = ActiveVideo(Entry("test", "video", "Sample film", 0L, "", false, streamUrl = "", sourceKind = "external"))

    /** Next in the queue after [video]: a video on the device that the live catalog lists, so it opens at once. */
    private val nextFilm = Entry("next", "video2", "Next film", 0L, "", true, streamUrl = "http://127.0.0.1:9/next")

    /**
     * The JNI boundary with the engine's transport (`peartube-media` `crates/player/src/engine/mod.rs`): `play` and
     * `pause` set it, `suspend` pauses, `resume` plays, and `resumePaused` stays paused. [calls] keeps their order and
     * handles; each open gets the next handle. [positionMs] is where the player is, and [elapse] moves it on only while the
     * transport plays. [seeks] keeps the seek targets; a seek does not move [positionMs], as when the player has not
     * reached the target yet. [durationMs] is 0 when the player does not know the duration, as native reports it, and
     * null when the state has none; [error] is the player's error.
     */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            var playing = false
            var buffering = false
            var positionMs = 5_000L
            var durationMs: Long? = 120_000L
            var error: String? = null
            val calls = mutableListOf<String>()
            val seeks = mutableListOf<Long>()
            val opened = AtomicLong()
            var polled = 0L

            /** The player clock: [ms] of playback pass, so the position moves on if the transport plays. */
            fun elapse(ms: Long) {
                if (playing) positionMs += ms
            }

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false): Long =
                opened.incrementAndGet()
            @JvmStatic @Implementation fun close(handle: Long) { calls += "close $handle" }
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) {}
            @JvmStatic @Implementation fun selectAudio(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun selectSubtitle(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) { seeks += ms }
            @JvmStatic @Implementation fun play(handle: Long) { playing = true; calls += "play $handle" }
            @JvmStatic @Implementation fun pause(handle: Long) { playing = false; calls += "pause $handle" }
            @JvmStatic @Implementation fun suspend(handle: Long) { playing = false; calls += "suspend $handle" }
            @JvmStatic @Implementation fun resume(handle: Long) { playing = true; calls += "resume $handle" }
            @JvmStatic @Implementation fun resumePaused(handle: Long) { playing = false; calls += "resumePaused $handle" }
            @JvmStatic @Implementation fun state(handle: Long): String {
                polled = handle
                return """{"positionMs":$positionMs,"durationMs":$durationMs,"playing":$playing,"buffering":$buffering,"ended":false,""" +
                    """"error":${error?.let { "\"$it\"" }},"tracks":[]}"""
            }
        }
    }

    @After fun dispose() {
        controller.pause().stop().destroy()
        host.destroy()
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    /** Opens [video] (handle 1) in the given transport state and waits until the player screen has read it. */
    private fun show(playing: Boolean = false, buffering: Boolean = false, positionMs: Long = 5_000L) {
        Player.playing = playing
        Player.buffering = buffering
        Player.positionMs = positionMs
        Player.durationMs = 120_000L
        Player.error = null
        Player.opened.set(0)
        Player.polled = 0
        model.activeVideo.value = video
        model.videoMode.value = VideoDisplayMode.Fullscreen
        activity.setContent {
            val mode = model.videoMode.collectAsState().value
            val active = model.activeVideo.collectAsState().value
            // As in App: a new playback or entry replaces the whole player screen.
            if (mode != VideoDisplayMode.Closed && active != null) {
                key(active.playbackId, active.entry.key) {
                    VideoSessionHost(model, host, active.entry, playbackId = active.playbackId, mode = mode)
                }
            }
        }
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.videoDurationMs.value == 120_000L &&
                model.isVideoPlaying.value == playing &&
                model.videoBuffering.value == buffering
        }
        rule.waitForIdle()
        Player.calls.clear()
        Player.seeks.clear()
    }

    private fun leaveApp() {
        controller.pause().stop()
    }

    /** Compose does not recompose while the activity is stopped, so ON_START reaches the observer of the old screen. */
    private fun returnToApp() {
        controller.start().resume()
        rule.waitForIdle()
    }

    /** Puts [nextFilm] after [video] in the queue, as Add to queue does while [video] plays. */
    private fun queueNextFilm() {
        model.entries.value = listOf(nextFilm)
        model.enqueueVideo(VideoQueueItem(entry = nextFilm, title = nextFilm.title))
        assertTrue("the queue has a next video", model.videoQueue.value.hasNext)
    }

    /**
     * Runs the main looper, not Compose, until [done] or for 5 s. The app does not recompose while it is stopped, so a test
     * of the app away must not make it recompose.
     */
    private fun awaitWhileAway(done: () -> Boolean): Boolean {
        val deadline = System.nanoTime() + 5_000_000_000L
        while (!done()) {
            if (System.nanoTime() > deadline) return false
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10L)
        }
        return true
    }

    @Test
    fun pausedVideoStaysPausedWhenTheAppReturns() {
        show()

        leaveApp()
        returnToApp()

        assertEquals(listOf("suspend 1", "resumePaused 1"), Player.calls)
        assertFalse("the video must stay paused", Player.playing)
        model.dispatchVideoMediaAction(MediaAction.Play)
        assertEquals("the controls stay live", listOf("suspend 1", "resumePaused 1", "play 1"), Player.calls)
        assertTrue(Player.playing)
    }

    @Test
    fun playPressedWhileAwayPlaysWhenTheAppReturns() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        assertEquals("Play is heard at once", listOf("suspend 1", "resume 1"), Player.calls)
        returnToApp()

        assertEquals(listOf("suspend 1", "resume 1"), Player.calls)
        assertTrue("the latest command was Play", Player.playing)
    }

    @Test
    fun playThenPausePressedWhileAwayStaysPausedWhenTheAppReturns() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        model.dispatchVideoMediaAction(MediaAction.Pause)
        returnToApp()

        assertEquals(listOf("suspend 1", "resume 1", "pause 1"), Player.calls)
        assertFalse("the latest command was Pause", Player.playing)
    }

    @Test
    fun notificationPlayPausePressedTwiceWhileAwayStaysPausedWhenTheAppReturns() {
        show()

        leaveApp()
        // The notification button sends TogglePlayPause through the media service, not Play or Pause.
        model.dispatchMediaAction(MediaAction.TogglePlayPause)
        model.dispatchMediaAction(MediaAction.TogglePlayPause)
        returnToApp()

        assertEquals(listOf("suspend 1", "resume 1", "pause 1"), Player.calls)
        assertFalse("the second press paused", Player.playing)
    }

    @Test
    fun videoClosedAfterPlayWhileAwayDoesNotPlayAgain() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        model.dispatchVideoMediaAction(MediaAction.Stop)
        assertEquals("Stop is heard at once", listOf("suspend 1", "resume 1", "suspend 1"), Player.calls)
        returnToApp()

        assertEquals(listOf("suspend 1", "resume 1", "suspend 1", "close 1"), Player.calls)
    }

    @Test
    fun videoReplacedAfterPlayWhileAwayDoesNotPlayAgainAndTheNewOneIsLeftAlone() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        // What AppModel.openVideo does for Next or any other video: a new ActiveVideo with a new playbackId.
        model.activeVideo.value = ActiveVideo(
            Entry("next", "video", "Next film", 0L, "", false, streamUrl = "", sourceKind = "external"),
            playbackId = 1L,
        )
        returnToApp()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            Player.polled == 2L
        }
        rule.waitForIdle()

        // Play came while the video was live, so it played at once; nothing reaches it after the replacement. It
        // plays on until the app returns, because a new video can start only then (a separate issue).
        assertEquals(listOf("suspend 1", "resume 1", "close 1"), Player.calls)
    }

    @Test
    fun playPressedWhileAwayAfterTheVideoWasReplacedDoesNotPlayTheOldOne() {
        show()

        leaveApp()
        model.activeVideo.value = ActiveVideo(
            Entry("next", "video", "Next film", 0L, "", false, streamUrl = "", sourceKind = "external"),
            playbackId = 1L,
        )
        // The old screen's controls stay registered until the app returns and the new screen replaces them.
        model.dispatchVideoMediaAction(MediaAction.Play)
        returnToApp()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            Player.polled == 2L
        }
        rule.waitForIdle()

        assertEquals(listOf("suspend 1", "resumePaused 1", "close 1"), Player.calls)
    }

    @Test
    fun notificationStopWhileAwayHaltsPlaybackAndTheReturnDoesNotRestartIt() {
        show(playing = true)

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        // The notification Stop button goes through the media service.
        model.dispatchMediaAction(MediaAction.Stop)
        assertEquals("Stop halts the player before the app returns", listOf("suspend 1"), Player.calls)
        assertFalse(Player.playing)
        Player.elapse(30_000L)
        assertEquals("the player clock stays where Stop left it", 65_000L, Player.positionMs)
        returnToApp()

        assertEquals("returning does not restart it", listOf("suspend 1", "close 1"), Player.calls)
        assertFalse(Player.playing)
    }

    @Test
    fun skipForwardPressedTwiceWhileAwayStartsAtThePlayingPositionAndAddsUp() {
        show(playing = true)

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        model.dispatchMediaAction(MediaAction.SkipForward)
        model.dispatchMediaAction(MediaAction.SkipForward)

        assertEquals(listOf(75_000L, 85_000L), Player.seeks)
    }

    @Test
    fun stopPressedWhileAwayRecordsThePlayingPosition() {
        show(playing = true)

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        model.dispatchMediaAction(MediaAction.Stop)
        assertEquals(65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
        returnToApp()

        assertEquals("after the return", 65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun stopPressedWhileAwayAfterSeekingBackKeepsThatPositionWhenTheAppReturns() {
        show(playing = true)

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        model.dispatchMediaAction(MediaAction.SeekTo, seekPositionMs = 2_000L)
        Player.positionMs = 2_000L // the player reached the seek target
        model.dispatchMediaAction(MediaAction.Stop)
        assertEquals(2_000L, model.watchHistory.value[video.entry.key]?.positionMs)
        returnToApp()

        // The screen last drew 5 000 before the app went away; closing it must not put that position back.
        assertEquals("after the return", 2_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun stopPressedWhileAwayAtTheStartSavesTheStart() {
        show(playing = true)

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        // Recent Watch holds that minute, so opening the video from there would resume at 65 s.
        @Suppress("UNCHECKED_CAST")
        (AppModel::class.java.getDeclaredField("_recentWatches").apply { isAccessible = true }.get(model) as MutableStateFlow<List<RecentWatchEntry>>)
            .value = listOf(
                RecentWatchEntry(
                    id = "lib:${video.entry.key}", kind = "library", title = "Sample film", entryKey = video.entry.key,
                    positionMs = 65_000L, durationMs = 120_000L,
                ),
            )
        model.dispatchMediaAction(MediaAction.SeekTo, seekPositionMs = 0L)
        Player.positionMs = 0L // the player reached the start
        model.dispatchMediaAction(MediaAction.Stop)
        returnToApp()

        // The user went back to the start, so the next open starts there; no older position may come back.
        assertEquals(0L, model.watchHistory.value[video.entry.key]?.positionMs)
        // Opening the video from Recent Watch starts at this resume position (AppModel.openRecentWatch).
        val recent = model.recentWatches.value.single { it.entryKey == video.entry.key }
        assertEquals("reopen from Recent Watch", 0L, RecentWatchStoreLogic.resumePositionMs(recent))
    }

    @Test
    fun stopPressedWhileAwayWithoutAPositionOrDurationKeepsTheSavedPosition() {
        show(positionMs = 65_000L) // paused at 65 000; the screen saves it when it opens
        assertEquals("saved before Stop", 65_000L, model.watchHistory.value[video.entry.key]?.positionMs)

        leaveApp()
        // The player reports 0 for its position and its duration, as for a stream it has not loaded, and no error.
        // Nobody went back to the start.
        Player.positionMs = 0L
        Player.durationMs = 0L
        model.dispatchMediaAction(MediaAction.Stop)
        returnToApp()

        assertEquals(65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun stopPressedWhileAwayWithoutADurationKeepsTheSavedPosition() {
        show(positionMs = 65_000L)

        leaveApp()
        Player.positionMs = 0L
        Player.durationMs = null // the player's state has no duration
        model.dispatchMediaAction(MediaAction.Stop)
        returnToApp()

        assertEquals(65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun stopPressedWhileAwayOnAPlayerErrorKeepsTheSavedPosition() {
        show(positionMs = 65_000L)

        leaveApp()
        Player.positionMs = 0L
        Player.error = "source failed"
        model.dispatchMediaAction(MediaAction.Stop)
        returnToApp()

        assertEquals(65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun stopPressedWhileAwayBeforeTheVideoPlayedSavesNothing() {
        show(positionMs = 0L) // opened, not played yet

        leaveApp()
        model.dispatchMediaAction(MediaAction.Stop)
        returnToApp()

        // The player was at 0 because it never played, not because the user went back to the start.
        assertEquals(null, model.watchHistory.value[video.entry.key])
    }

    @Test
    fun playingVideoIsNotSuspended() {
        show(playing = true)

        leaveApp()
        returnToApp()

        assertEquals(emptyList<String>(), Player.calls)
    }

    @Test
    fun bufferingVideoIsNotSuspended() {
        show(buffering = true)

        leaveApp()
        returnToApp()

        assertEquals(emptyList<String>(), Player.calls)
    }

    @Test
    fun pausedVideoInPipIsNotSuspended() {
        show()
        model.videoMode.value = VideoDisplayMode.Pip
        rule.waitForIdle()

        leaveApp()
        returnToApp()

        assertEquals(emptyList<String>(), Player.calls)
    }

    @Test
    fun nextPressedWhileAwayStopsTheOldVideoAndSavesWhereItPlayed() {
        show(playing = true)
        queueNextFilm()

        leaveApp()
        Player.elapse(60_000L) // a minute of audio while away
        // The lockscreen and notification Next buttons go through the media service.
        model.dispatchMediaAction(MediaAction.Next)
        assertEquals("the queue moved on", nextFilm.key, model.activeVideo.value?.entry?.key)

        assertEquals("the old video's saved position", 65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
        assertTrue(
            "the old video stops at once: ${Player.calls}",
            Player.calls.any { it == "suspend 1" || it == "pause 1" || it == "close 1" },
        )
        returnToApp()

        assertEquals("after the return", 65_000L, model.watchHistory.value[video.entry.key]?.positionMs)
    }

    @Test
    fun nextPressedWhileAwayPlaysTheNextVideoBeforeTheAppReturns() {
        show(playing = true)
        queueNextFilm()

        leaveApp()
        model.dispatchMediaAction(MediaAction.Next)
        assertEquals("the queue moved on", nextFilm.key, model.activeVideo.value?.entry?.key)

        assertTrue("the next video has its own player before the app returns", awaitWhileAway { Player.opened.get() == 2L })
    }

    @Test
    fun videoEndingWhileAwayInBackgroundAudioPlaysTheNextVideoBeforeTheAppReturns() {
        show(playing = true)
        model.videoMode.value = VideoDisplayMode.BackgroundAudio
        rule.waitForIdle()
        queueNextFilm()

        leaveApp()
        Player.positionMs = 120_000L // the video played to its end
        Player.playing = false
        // Outside full screen the poll loop of the player screen calls this at the end. The harness does not run that loop
        // while the app is away.
        model.onVideoPlaybackEnded()
        assertEquals("the queue moved on", nextFilm.key, model.activeVideo.value?.entry?.key)

        assertTrue("the next video has its own player before the app returns", awaitWhileAway { Player.opened.get() == 2L })
    }
}
