package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class MusicBackgroundSaveTest {
    private fun track(n: Int): TrackItem {
        val entry = Entry(
            key = "track-$n",
            id = "mb:bt:s01e0$n",
            title = "John Coltrane · Blue Train",
            size = 10_000_000L * n,
            sha256 = "sha-$n",
            local = true,
            streamUrl = "http://127.0.0.1:8175/blob/$n",
            season = 1,
            episode = n,
            seriesKey = "mb:bt",
            music = MusicMeta(title = "Song $n", artist = "John Coltrane"),
        )
        return TrackItem(
            entry = entry,
            title = "Song $n",
            artist = "John Coltrane",
            album = "Blue Train",
            albumKey = "album:mb:bt",
            hue = 120,
            seed = 1234L,
            trackNo = "0$n",
            disc = 1,
            track = n,
        )
    }

    @Test
    fun onBackgroundWritesTheCurrentMusicStateImmediately() {
        val app = RuntimeEnvironment.getApplication()
        val file = File(app.filesDir, "music-state.json")
        val state = MusicQueue.playList(
            state = MusicState(),
            items = listOf(track(1), track(2), track(3)),
            startIndex = 1,
            sourceLabel = "Blue Train",
            shuffleOn = false,
            nowMs = 100L,
        ).state.copy(
            positionMs = 42_500L,
            durationMs = 240_000L,
            playing = true,
            buffering = true,
            updatedAt = 1234L,
        )
        file.writeText(MusicQueue.toJson(state).toString())
        val model = AppModel(app)
        var failure: Throwable? = null
        try {
            // The file moves on while the player keeps the restored state.
            file.writeText(MusicQueue.toJson(state.copy(positionMs = 111L, updatedAt = 999L)).toString())

            model.onBackground()

            val saved = MusicQueue.fromJson(JSONObject(file.readText(Charsets.UTF_8)))
            assertEquals("background saves the current position", 42_500L, saved.positionMs)
            assertEquals("background saves the current state", 1234L, saved.updatedAt)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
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
            shadowOf(Looper.getMainLooper()).idle()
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
