package com.peartube.app

import android.app.Application
import android.os.Looper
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
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class TorrentStartEndTest {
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
