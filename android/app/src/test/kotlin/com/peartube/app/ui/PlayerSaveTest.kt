package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import com.peartube.app.AppModel
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.Status
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** The save state of an external video on its page and in its player. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PlayerSaveTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private val watch = DiscoverWatchResult(
        id = "youtube:abc123def45",
        title = "Sample video",
        webpageUrl = "https://www.youtube.com/watch?v=abc123def45",
        acquireId = "clip:abcdef0123456789",
        streamUrl = "/v1/discover/stream/abc123def45",
    )
    // A related video. The page can move on to it while the player keeps the video above.
    private val related = DiscoverWatchResult(
        id = "youtube:bcd234efg56",
        title = "Related video",
        webpageUrl = "https://www.youtube.com/watch?v=bcd234efg56",
        acquireId = "clip:1122334455667788",
        streamUrl = "/v1/discover/stream/bcd234efg56",
    )

    // The local relay. It takes the save as job j1 and lists that job with the status that the test sets.
    private val relay = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    @Volatile private var saveTaken = false
    @Volatile private var jobStatus = "downloading"
    // The relay holds a request for a watch result until the test opens this gate, then answers that it has none.
    private val watchAsked = CountDownLatch(1)
    private val watchGate = CountDownLatch(1)
    private val relayThread = thread(isDaemon = true) {
        while (true) {
            val client = try { relay.accept() } catch (_: SocketException) { break }
            // Each request has its own thread, so a held request does not delay the others. A client that hangs up
            // early ends only its own request.
            thread(isDaemon = true) {
                try { client.use { answer(it) } } catch (_: IOException) { return@thread }
            }
        }
    }

    private fun answer(client: Socket) {
        val input = client.getInputStream().buffered()
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val next = input.read()
            if (next < 0) return
            head.append(next.toChar())
        }
        val length = Regex("(?im)^content-length:\\s*(\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
        repeat(length) { input.read() }
        val request = head.toString().substringBefore(" HTTP/")
        if (request == "POST /v1/discover/watch") {
            watchAsked.countDown()
            watchGate.await(5, TimeUnit.SECONDS)
        }
        val job = JSONObject().put("jobId", "j1").put("id", watch.acquireId).put("status", jobStatus)
        val reply = when (request) {
            "POST /v1/acquire" -> job.also { saveTaken = true }
            "GET /v1/jobs" -> JSONObject().put("jobs", if (saveTaken) JSONArray().put(job) else JSONArray())
            else -> null
        }
        val body = (reply ?: JSONObject().put("error", "not in this test")).toString().toByteArray()
        val status = if (reply == null) "404 Not Found" else "200 OK"
        val header = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
            "Connection: close\r\n\r\n"
        client.getOutputStream().apply {
            write(header.toByteArray() + body)
            flush()
        }
    }

    @Before fun offline() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @After fun dispose() {
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
        relay.close()
        relayThread.join(3_000)
    }

    private fun count(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().size

    // The engine runs the relay above, and the page of the video is open.
    private fun openPage() {
        val apiUrl = "http://127.0.0.1:${relay.localPort}"
        // The engine started long before the save: skip the start-up loads that a new apiUrl runs.
        model.javaClass.getDeclaredField("lastLoadedApiUrl").apply { isAccessible = true }.set(model, apiUrl)
        model.status.value = Status.from(JSONObject().put("apiUrl", apiUrl))
        @Suppress("UNCHECKED_CAST")
        (model.field("_externalVideoWatch") as MutableStateFlow<DiscoverWatchResult?>).value = watch
        activity.setContent { ExternalVideoWatchScreen(model, url = watch.webpageUrl, onBack = {}) }
        rule.waitForIdle()
    }

    // The player saves its video, and the relay takes the save as job j1.
    private fun saveFromThePlayer() {
        model.saveActiveExternalStream()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            !model.externalSaveBusy.value
        }
        assertTrue("the relay took the save", saveTaken)
    }

    // Save video on the page starts a save, and the relay takes the save as job j1.
    private fun saveFromThePage() {
        rule.onNodeWithText("Save video").performClick()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.discoverSubmittingIds.value.isEmpty()
        }
        assertTrue("the relay took the save", saveTaken)
    }

    // The page moves on to the related video, as after a tap on it. The player keeps its video.
    private fun openRelatedPage() {
        @Suppress("UNCHECKED_CAST")
        (model.field("_externalVideoWatch") as MutableStateFlow<DiscoverWatchResult?>).value = related
        activity.setContent { ExternalVideoWatchScreen(model, url = related.webpageUrl, onBack = {}) }
        rule.waitForIdle()
    }

    // The download of job j1 fails, and the app reads a job list that shows the failure.
    private fun failTheJob() {
        jobStatus = "failed"
        model.refreshAcquireJobs()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.acquireJobs.value.any { it.jobId == "j1" && it.isFailed }
        }
        rule.waitForIdle()
    }

    // The player saves the video whose page is open below it. As after Save video on the page, the page follows
    // the save by its job: it reads Saving… while the relay downloads, and In library once the job is done.
    @Test fun pageShowsInLibraryWhenThePlayerSaveEndsNotWhenItStarts() {
        openPage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()

        saveFromThePlayer()
        assertEquals("while the job downloads", 0, count(hasText("In library")))
        assertEquals("while the job downloads", 1, count(hasText("Saving…")))

        jobStatus = "done"
        model.refreshAcquireJobs()
        rule.waitUntil(5_000) { count(hasText("In library")) == 1 }
    }

    // Watch on the page plays the video again while the player's save of it runs. The new player starts from
    // the state of the page, Saving…, so its Save button stays off and cannot start a second job.
    @Test fun replayWhileThePlayerSaveRunsKeepsSaveOff() {
        openPage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        assertEquals("before the save", false, model.activeExternalPlayback.value?.saved)

        saveFromThePlayer()
        val saving = model.activeVideo.value?.playbackId
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        assertNotEquals("the page played the video again", saving, model.activeVideo.value?.playbackId)
        assertEquals("while the job downloads", true, model.activeExternalPlayback.value?.saved)
    }

    // Save video on the page starts a save, and Watch opens the player while the job downloads, so the player has
    // Save off. When the download fails, the page offers Save video again, and the open player offers Save again.
    @Test fun playerOffersSaveAgainWhenThePageSaveFails() {
        openPage()
        saveFromThePage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        assertEquals("while the job downloads", true, model.activeExternalPlayback.value?.saved)

        jobStatus = "failed"
        model.refreshAcquireJobs()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            count(hasText("Save video")) == 1
        }
        assertEquals("after the download failed", false, model.activeExternalPlayback.value?.saved)
    }

    // Save video on the page of video A, then Watch. The page moves on to the related video B while the player of
    // A stays open, for example minimized. When the download of A fails, the player of A offers Save again.
    @Test fun playerOffersSaveAgainWhenThePageSaveFailsAfterThePageMovedOn() {
        openPage()
        saveFromThePage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        assertEquals("while the job downloads", true, model.activeExternalPlayback.value?.saved)

        openRelatedPage()
        failTheJob()
        assertEquals("the player keeps video A", watch.webpageUrl, model.activeExternalPlayback.value?.discoverUrl)
        assertEquals("after the download failed", false, model.activeExternalPlayback.value?.saved)
    }

    // The player of video A saves A while the page shows the related video B. When the download fails, the player
    // offers Save again.
    @Test fun playerOffersSaveAgainWhenItsSaveFailsWhileThePageShowsAnotherVideo() {
        openPage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        openRelatedPage()

        saveFromThePlayer()
        assertEquals("while the job downloads", true, model.activeExternalPlayback.value?.saved)
        failTheJob()
        assertEquals("after the download failed", false, model.activeExternalPlayback.value?.saved)
    }

    // Save video on the page, then Watch. Playback recovery asks the relay for the watch result again, and the
    // download fails while that request runs. The request fails too, so recovery reopens the player with the session
    // from before the download failed. The player must still offer Save again.
    @Test fun playbackRecoveryAfterAFailedSaveOffersSaveAgain() {
        openPage()
        saveFromThePage()
        rule.onNodeWithText("Watch").performClick()
        rule.waitForIdle()
        assertEquals("while the job downloads", true, model.activeExternalPlayback.value?.saved)

        val video = checkNotNull(model.activeVideo.value)
        model.recoverActiveVideo(
            entry = video.entry, playbackId = video.playbackId, errorText = "Connection reset",
            resumePositionMs = 0L, manualRetry = true,
        )
        assertTrue("recovery asked for the watch result", watchAsked.await(5, TimeUnit.SECONDS))
        failTheJob()
        assertEquals("after the download failed", false, model.activeExternalPlayback.value?.saved)

        watchGate.countDown()
        rule.waitUntil(5_000) {
            rule.waitForIdle()
            model.activeVideo.value?.playbackId != video.playbackId
        }
        rule.waitForIdle()
        assertEquals("after recovery reopened the player", false, model.activeExternalPlayback.value?.saved)
    }
}
