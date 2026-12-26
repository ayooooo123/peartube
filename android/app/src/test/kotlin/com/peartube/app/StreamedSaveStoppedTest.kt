package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.cancel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** A streamed song whose save job leaves the job list, as after an engine restart, is not shown as saved. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class StreamedSaveStoppedTest {
    @Volatile private var reply = JSONObject().put("jobs", JSONArray())
    private val lists = AtomicInteger()
    private val saves = AtomicInteger()

    // The HTTP API of the engine: it answers a save with the running job j1, and every other request with [reply].
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).also { server ->
        thread(isDaemon = true) {
            while (true) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                runCatching {
                    socket.use {
                        val input = it.getInputStream().bufferedReader()
                        val request = input.readLine().orEmpty()
                        var length = 0
                        while (true) {
                            val line = input.readLine().orEmpty()
                            if (line.isEmpty()) break
                            if (line.startsWith("Content-Length:", true)) length = line.substringAfter(':').trim().toInt()
                        }
                        repeat(length) { input.read() }
                        val save = "POST /v1/acquire" in request
                        if (save) saves.incrementAndGet()
                        val body = (if (save) job("downloading") else reply).toString().toByteArray()
                        it.getOutputStream().write(
                            ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
                                "Connection: close\r\n\r\n").toByteArray() + body,
                        )
                        if ("/v1/jobs" in request) lists.incrementAndGet()
                    }
                }
            }
        }
    }
    private val model = AppModel(RuntimeEnvironment.getApplication())

    @After
    fun close() {
        server.close()
        val scope = AppModel::class.java.getDeclaredField("scope").apply { isAccessible = true }.get(model)
        (scope as CoroutineScope).cancel()
        model.onCleared()
    }

    @Test
    fun aVanishedJobIsNotSaved() {
        track("running")
        read(JSONObject().put("jobs", JSONArray())) { model.acquireJobs.value.isEmpty() }
        assertEquals("nothing shows that the song is saved", emptySet<String>(), model.streamingSavedKeys.value)
        assertEquals("the person sees that the save stopped", setOf("song"), stoppedSongs())
    }

    @Test
    fun aJobThatNoListEverShowedIsStopped() {
        serve()
        model.streamingSaveJobs.value = mapOf("song" to "j1")
        val before = lists.get()
        model.refreshAcquireJobs()
        until("the engine answered") { lists.get() > before }
        settle()
        assertEquals("the person sees that the save stopped", setOf("song"), stoppedSongs())
    }

    @Test
    fun aListFromBeforeTheSaveStopsNothing() {
        serve()
        settle()
        val order = AppModel::class.java.getDeclaredField("jobLists").apply { isAccessible = true }.get(model)
        val bind = AppModel::class.java.declaredMethods.first { it.name == "bindStreamingSaveJob" }
        // The next list counts as one from before the save: the save starts after two more requests.
        repeat(2) { (order as JobListOrder).start() }
        bind.apply { isAccessible = true }.invoke(model, setOf("song"), AcquireJob.from(job("downloading")))
        AppModel::class.java.getDeclaredField("jobLists").apply { isAccessible = true }.set(model, JobListOrder())
        val before = lists.get()
        model.refreshAcquireJobs()
        until("the engine answered") { lists.get() > before }
        settle()
        assertEquals("the save goes on", mapOf("song" to "j1"), model.streamingSaveJobs.value)
        assertEquals(emptySet<String>(), stoppedSongs())
    }

    @Test
    fun aStoppedSongThatRunsAgainShowsItWhenTheAppComesToTheFront() {
        stopTheSong()
        reply = jobs("running")
        model.onForeground()
        until("the song is saving again") { stoppedSongs().isEmpty() }
        assertEquals(mapOf("song" to "j1"), model.streamingSaveJobs.value)
    }

    @Test
    fun aStoppedSongThatIsDoneAfterAllIsShownByItself() {
        stopTheSong()
        reply = jobs("done")
        later(31)
        until("the song is saved") { "song" in model.streamingSavedKeys.value }
        assertEquals(emptySet<String>(), stoppedSongs())
    }

    @Test
    fun theSearchForAStoppedSaveEnds() {
        stopTheSong()
        val before = lists.get()
        repeat(22) { later(30) }
        val after = lists.get()
        assertTrue("the phone looks again", after > before)
        repeat(4) { later(30) }
        assertEquals("the phone stops looking", after, lists.get())
    }

    // The song's buttons take this state.
    @Test
    fun aStoppedSongOffersARetry() {
        val song = TrackItem(
            entry = Entry(key = "song", id = "song", title = "Song", size = 0L, sha256 = "", local = false, streamUrl = ""),
            title = "Song", artist = "Artist", album = "", albumKey = "", hue = 1, seed = 1L,
            externalStreamSource = "Streaming", externalVideoId = "ylXk1LBvIqU",
        )
        // By name: the class must also compile on code without the stopped songs.
        val resolve = Class.forName("com.peartube.app.AppModelKt").methods.first { it.name == "resolveStreamSaveState" }
        assertEquals("the state knows the stopped songs", 7, resolve.parameterCount)
        val keys = setOf(song.key)
        fun state(jobs: Map<String, String>, submitting: Set<String>) =
            resolve.invoke(null, song, LibraryCatalog.Empty, emptyList<AcquireJob>(), jobs, submitting, emptySet<String>(), keys)
                .toString()
        assertEquals("Stopped", state(emptyMap(), emptySet()))
        assertEquals("Stopped", state(mapOf(song.key to "j1"), emptySet()))
        assertEquals("a retry runs", "Saving", state(emptyMap(), keys))
    }

    private val video = DiscoverWatchResult(id = "v1", webpageUrl = "https://v.example/1", title = "V", acquireId = "yt:x")
    private fun videoState() = model.externalSaves.value.state(externalSaveKey("v1", audioOnly = false), emptySet()).name

    @Test
    fun aDoubleTapSavesAVideoOnce() {
        serve(jobs("downloading"))
        model.saveDiscoverVideo(video)
        model.saveDiscoverVideo(video)
        until("the save runs") { saves.get() > 0 && videoState() == "Saving" }
        settle()
        assertEquals(1, saves.get())
    }

    // The video save runs as job j1, and then a job list leaves j1 out.
    private fun stopTheVideo() {
        serve(jobs("downloading"))
        model.saveDiscoverVideo(video)
        until("the phone read the job") { model.acquireJobs.value.any { it.jobId == "j1" } && saves.get() == 1 }
        settle()
        read(JSONObject().put("jobs", JSONArray())) { model.acquireJobs.value.isEmpty() }
        assertEquals("Stopped", videoState())
    }

    @Test
    fun aRetryFollowsAJobThatIsBack() {
        stopTheVideo()
        reply = jobs("downloading")
        model.saveDiscoverVideo(video)
        model.saveDiscoverVideo(video)
        settle()
        assertEquals("no second save", 1, saves.get())
        assertEquals("Saving", videoState())
    }

    @Test
    fun aRetryWithoutAJobListStaysStopped() {
        stopTheVideo()
        reply = JSONObject()
        model.saveDiscoverVideo(video)
        until("the save is stopped again") { videoState() == "Stopped" }
        assertEquals("the person is told", "Could not save V.", model.error.value)
        assertEquals("no save on an unknown state", 1, saves.get())
    }

    @Test
    fun aDoubleTapOnRetrySavesOnce() {
        stopTheVideo()
        model.saveDiscoverVideo(video)
        model.saveDiscoverVideo(video)
        until("the retry reached the engine") { saves.get() > 1 }
        settle()
        assertEquals(2, saves.get())
    }

    // By name: the class must also compile on code without this list.
    private fun stoppedSongs(): Set<*> {
        val stopped = model.javaClass.methods.firstOrNull { it.name == "getStreamingStoppedKeys" }
        assertTrue("the phone knows the stopped songs", stopped != null)
        return (stopped!!.invoke(model) as kotlinx.coroutines.flow.StateFlow<*>).value as Set<*>
    }

    private fun stopTheSong() {
        track("running")
        read(JSONObject().put("jobs", JSONArray())) { model.acquireJobs.value.isEmpty() }
        assertEquals(setOf("song"), stoppedSongs())
    }

    private fun later(seconds: Long) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(seconds))
        settle()
    }

    @Test
    fun aReplyThatIsNoJobListEndsNoSave() {
        track("running")
        val before = lists.get()
        reply = JSONObject()
        model.refreshAcquireJobs()
        until("the engine answered") { lists.get() > before }
        settle()
        assertEquals(emptySet<String>(), model.streamingSavedKeys.value)
        assertEquals("the save goes on", mapOf("song" to "j1"), model.streamingSaveJobs.value)
    }

    @Test
    fun aDoneJobIsSaved() {
        track("running")
        read(jobs("done")) { model.acquireJobs.value.any { it.isDone } }
        assertEquals(setOf("song"), model.streamingSavedKeys.value)
    }

    private fun job(status: String) = JSONObject().put("jobId", "j1").put("id", "yt:x").put("status", status)

    private fun jobs(status: String) = JSONObject().put("jobs", JSONArray().put(job(status)))

    private fun serve(list: JSONObject = JSONObject().put("jobs", JSONArray())) {
        reply = list
        model.status.value = Status.from(JSONObject().put("apiUrl", "http://127.0.0.1:${server.localPort}"))
    }

    // A streamed song whose save runs as job j1, which a job list showed.
    private fun track(status: String) {
        model.streamingSaveJobs.value = mapOf("song" to "j1")
        serve(jobs(status))
        read(jobs(status)) { model.acquireJobs.value.any { it.jobId == "j1" } }
    }

    private fun read(list: JSONObject, applied: () -> Boolean) {
        reply = list
        model.refreshAcquireJobs()
        until("the phone read the job list", applied)
    }

    private fun settle() = repeat(30) {
        shadowOf(Looper.getMainLooper()).idle()
        Thread.sleep(10)
    }

    private fun until(what: String, done: () -> Boolean) {
        repeat(500) {
            shadowOf(Looper.getMainLooper()).idle()
            if (done()) return
            Thread.sleep(10)
        }
        fail("timed out: $what")
    }
}
