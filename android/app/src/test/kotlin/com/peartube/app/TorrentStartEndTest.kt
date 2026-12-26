package com.peartube.app

import android.app.Application
import android.os.Looper
import android.view.Surface
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.app.ui.MiniCutoutRect
import com.peartube.app.ui.VideoSessionHost
import org.junit.Rule
import org.robolectric.Robolectric
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

/**
 * A BitTorrent stream that no peer served before its start budget ran out ends there: its player closes, and
 * the media service, which holds a wake lock while the video plays or buffers, sees a stopped video.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class, TorrentStartEndTest.StreamPlayer::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player"],
)
class TorrentStartEndTest {
    @get:Rule val compose = createEmptyComposeRule()

    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    class StreamPlayer {
        companion object {
            @Volatile var timeout = false
            @Volatile var opens = 0L
            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @Implementation fun openWithOptions(url: String, font: String?, audio: String?, rate: String?, fel: Boolean, isBitTorrent: Boolean = false) = ++opens
            @JvmStatic @Implementation fun state(handle: Long): String {
                val error = if (handle == 1L && timeout) "\"read timeout\"" else "null"
                return """{"tracks":[],"positionMs":0,"durationMs":null,"playing":false,"buffering":true,"ended":false,"error":$error}"""
            }
            @JvmStatic @Implementation fun close(handle: Long) {}
            @JvmStatic @Implementation fun registerSurface(surface: Surface, role: Int) = 1L
            @JvmStatic @Implementation fun surfaceRegistrationError(id: Long): String? = null
            @JvmStatic @Implementation fun retireSurface(id: Long, keepReceipt: Boolean) = 1
            @JvmStatic @Implementation fun surfaceRetirementStatus(id: Long) = 1
            @JvmStatic @Implementation fun setDisplayVsync(hwVsyncNs: Long, periodNs: Long) {}
            @JvmStatic @Implementation fun setBackgroundAudio(handle: Long, enabled: Boolean) {}
        }
    }

    @Test fun minimizedVideoKeepsItsCutoutAcrossFirstPieceTimeoutUntilExit() =
        stationaryReopen(VideoDisplayMode.Mini)

    @Test fun fullscreenVideoKeepsItsBoundsAcrossFirstPieceTimeoutUntilExit() =
        stationaryReopen(VideoDisplayMode.Fullscreen)

    private fun stationaryReopen(mode: VideoDisplayMode) {
        StreamPlayer.timeout = false
        StreamPlayer.opens = 0L
        val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = controller.get()
        val model = AppModel(activity.application)
        val host = PlayerHost(activity)
        fun surfaceRoot(): View? {
            fun video(view: View): SurfaceView? = when (view) {
                is SurfaceView -> view
                is ViewGroup -> (0 until view.childCount).firstNotNullOfOrNull { video(view.getChildAt(it)) }
                else -> null
            }
            return video(activity.findViewById(android.R.id.content))?.parent as? View
        }
        fun bounds(root: View) = listOf(root.translationX, root.translationY, root.layoutParams.width, root.layoutParams.height)
        val mini = mode == VideoDisplayMode.Mini
        val entry = Entry("t", "t", "Torrent", 100L, "", false, source = "bittorrent", streamUrl = "http://127.0.0.1:8174/v1/external/stream/t", sourceKind = "external")
        val mounted = mutableStateOf(true)
        var provider: (() -> MiniCutoutRect?)? = null
        val publish: ((() -> MiniCutoutRect?)?) -> Unit = { provider = it }
        try {
            model.activeExternalPlayback.value = ActiveExternalPlayback("t", "t", entry.title, provider = "bittorrent")
            model.activeVideo.value = ActiveVideo(entry)
            model.videoMode.value = mode
            activity.setContent {
                if (mounted.value) VideoSessionHost(model, host, entry, mode = mode, onMiniCutoutProviderChanged = publish)
            }
            compose.waitForIdle()
            compose.waitUntil(10_000) { StreamPlayer.opens == 1L }
            val original = compose.runOnIdle { surfaceRoot()!! }
            val initialBounds = bounds(original)
            assertEquals(View.VISIBLE, original.visibility)
            assertEquals(mini, original.clipToOutline)
            val initial = provider
            if (mini) assertTrue(initial!!()!!.width > 0 && initial()!!.height > 0)
            StreamPlayer.timeout = true
            compose.mainClock.advanceTimeBy(600)
            val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
            while (StreamPlayer.opens < 2L && System.nanoTime() < deadline) {
                compose.mainClock.advanceTimeBy(300)
                shadowOf(Looper.getMainLooper()).idle()
            }
            compose.runOnIdle {
                assertEquals("timeout reopens the stream", 2L, StreamPlayer.opens)
                val replacement = surfaceRoot()!!
                assertTrue("the old surface retired", replacement !== original)
                assertEquals("stationary $mode surface is visible", View.VISIBLE, replacement.visibility)
                assertEquals("same $mode bounds", initialBounds, bounds(replacement))
                assertEquals("mini chrome matches mode", mini, replacement.clipToOutline)
                assertTrue("the mounted player keeps its cutout provider", provider === initial)
                if (mini) assertTrue(provider!!()!!.width > 0 && provider!!()!!.height > 0)
                mounted.value = false
            }
            compose.runOnIdle {
                assertEquals("exit removes the cutout", null, provider)
                assertEquals("exit removes native views", null, surfaceRoot())
            }
        } finally {
            controller.pause().stop().destroy()
            shutDown(model)
        }
    }

    /**
     * endTorrentStart, loaded by name: CI proof runs this file against the base revision too, where it is
     * missing, and only an assertion failure there proves the regression.
     */
    private val endTorrentStart = runCatching {
        Class.forName("com.peartube.app.ui.PlayScreenKt")
            .getMethod("endTorrentStart", AppModel::class.java, Long::class.javaPrimitiveType, Function1::class.java)
    }.getOrNull()

    @Test
    fun aTorrentNoPeerServedClosesItsPlayerAndStopsBuffering() {
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            val entry = Entry(
                key = "external:torrent",
                id = "external:torrent",
                title = "Big Buck Bunny",
                size = 276_134_947L,
                sha256 = "",
                local = false,
                streamUrl = "http://127.0.0.1:8174/v1/external/stream/t",
                sourceKind = "external",
            )
            model.activeVideo.value = ActiveVideo(entry = entry, playbackId = 1L)
            model.videoMode.value = VideoDisplayMode.Fullscreen
            // The player waits for the first piece, so the media service sees a buffering video.
            model.updateVideoPlaybackState(playing = true, displayAspect = null, buffering = true)
            assertTrue("waiting for peers buffers", model.currentMediaSnapshot().buffering)

            assertNotNull("a torrent start that ran out ends in one place", endTorrentStart)
            val closed = mutableListOf<Long>()
            endTorrentStart!!.invoke(null, model, 42L, { handle: Long -> closed += handle })

            assertEquals("the player is closed", listOf(42L), closed)
            val service = model.currentMediaSnapshot()
            assertTrue("the video and its error stay on screen", service.active)
            assertFalse("the media service sees no playback", service.playing)
            assertFalse("the media service sees no buffering, so it holds no wake lock", service.buffering)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
            // A cleanup failure must not hide the test's own failure.
            try {
                shutDown(model)
            } catch (t: Throwable) {
                failure?.addSuppressed(t) ?: throw t
            }
        }
    }

    /**
     * onCleared() leaves the scopes and the worklet thread that AppModel, Worker and EngineBridge own. This
     * ends each of them and checks that each one ended within a bound. Shared dispatchers stay untouched.
     */
    private fun shutDown(model: AppModel) {
        model.onCleared()
        val worker = model.worker
        val bridge = privateField(worker, "bridge")
        val jobs = listOf(
            "AppModel.scope" to (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            "Worker.scope" to (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
            "EngineBridge.writerScope" to (privateField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.second.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.second.isCompleted } && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle() // children on Dispatchers.Main finish cancelling here
            Thread.sleep(10)
        }
        jobs.forEach { (name, job) -> assertTrue("$name ended", job.isCompleted) }
        assertTrue(
            "the Worker.lifecycle thread ended",
            (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS),
        )
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
