package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import com.peartube.app.ActiveVideo
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.MediaAction
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.VideoDisplayMode
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements

/**
 * The phone player across ON_STOP and ON_START (screen lock, app switch, return). The real VideoSessionHost, its
 * lifecycle observer and its media-control bridge run; only the JNI boundary and the offline worker are shadowed.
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

    /**
     * The JNI boundary with the engine's transport (`peartube-media` `crates/player/src/engine/mod.rs`): `play` and
     * `pause` set it, `suspend` pauses, `resume` plays, and `resumePaused` stays paused. [calls] keeps their order.
     */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            var playing = false
            var buffering = false
            val calls = mutableListOf<String>()

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @JvmOverloads @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, isBitTorrent: Boolean = false): Long = 1L
            @JvmStatic @Implementation fun close(handle: Long) {}
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) {}
            @JvmStatic @Implementation fun selectAudio(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun selectSubtitle(handle: Long, stream: Int) {}
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) {}
            @JvmStatic @Implementation fun play(handle: Long) { playing = true; calls += "play" }
            @JvmStatic @Implementation fun pause(handle: Long) { playing = false; calls += "pause" }
            @JvmStatic @Implementation fun suspend(handle: Long) { playing = false; calls += "suspend" }
            @JvmStatic @Implementation fun resume(handle: Long) { playing = true; calls += "resume" }
            @JvmStatic @Implementation fun resumePaused(handle: Long) { playing = false; calls += "resumePaused" }
            @JvmStatic @Implementation fun state(handle: Long) =
                """{"positionMs":5000,"durationMs":120000,"playing":$playing,"buffering":$buffering,"ended":false,"tracks":[]}"""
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

    /** Opens a video in the given transport state and waits until the player screen has read it. */
    private fun show(playing: Boolean = false, buffering: Boolean = false) {
        Player.playing = playing
        Player.buffering = buffering
        val video = ActiveVideo(Entry("test", "video", "Sample film", 0L, "", false, streamUrl = "", sourceKind = "external"))
        model.activeVideo.value = video
        model.videoMode.value = VideoDisplayMode.Fullscreen
        activity.setContent {
            val mode = model.videoMode.collectAsState().value
            if (mode != VideoDisplayMode.Closed) VideoSessionHost(model, host, video.entry, playbackId = video.playbackId, mode = mode)
        }
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.videoDurationMs.value == 120_000L &&
                model.isVideoPlaying.value == playing &&
                model.videoBuffering.value == buffering
        }
        rule.waitForIdle()
        Player.calls.clear()
    }

    private fun leaveApp() {
        controller.pause().stop()
    }

    private fun returnToApp() {
        controller.start().resume()
        rule.waitForIdle()
    }

    @Test
    fun pausedVideoStaysPausedWhenTheAppReturns() {
        show()

        leaveApp()
        returnToApp()

        assertEquals(listOf("suspend", "resumePaused"), Player.calls)
        assertFalse("the video must stay paused", Player.playing)
    }

    @Test
    fun playPressedWhileAwayPlaysWhenTheAppReturns() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        returnToApp()

        assertEquals(listOf("suspend", "play", "resume"), Player.calls)
        assertTrue("the latest command was Play", Player.playing)
    }

    @Test
    fun playThenPausePressedWhileAwayStaysPausedWhenTheAppReturns() {
        show()

        leaveApp()
        model.dispatchVideoMediaAction(MediaAction.Play)
        model.dispatchVideoMediaAction(MediaAction.Pause)
        returnToApp()

        assertEquals(listOf("suspend", "play", "pause", "resumePaused"), Player.calls)
        assertFalse("the latest command was Pause", Player.playing)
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
}
