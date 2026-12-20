package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Entry
import com.peartube.app.MusicMeta
import com.peartube.app.Settings
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** The Save to PearTube button of the TV player for an external video, and the Save buttons of its video page. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvPlayerSaveTest {
    private val watch = DiscoverWatchResult(
        id = "youtube:abc123def45",
        title = "Sample video",
        webpageUrl = "https://www.youtube.com/watch?v=abc123def45",
        acquireId = "clip:abcdef0123456789",
        streamUrl = "/v1/discover/stream/abc123def45",
    )

    // A saved channel makes the TV start as a linked TV, which can save. The TV searches the library of the engine
    // below (searchTheLibrary).
    private val model = ApplicationProvider.getApplicationContext<Context>().let { ctx ->
        Settings(tracker = "a".repeat(64)).save(File(ctx.noBackupFilesDir, "cast"))
        TvModel(ctx, ReceiverWorker(ctx), librarySearch = { searchTheLibrary() })
    }

    // Reads the video page that onThePage renders.
    @get:Rule val compose = createEmptyComposeRule()

    // The local relay. It takes each save as job j1 and lists that job with the status that the test sets. A relay
    // that restored j1 after a restart lists it before any save. With audioSave, j1 is an audio save: the engine keeps
    // the music tags of an audio save on its job.
    private val relay = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val saves = AtomicInteger()
    @Volatile private var jobStatus = "downloading"
    @Volatile private var restored = false
    @Volatile private var audioSave = false
    // True once the relay has shown job j1 as done, in the job list or in its answer to a save.
    @Volatile private var doneListed = false
    private val relayThread = thread(isDaemon = true) {
        while (true) {
            val client = try { relay.accept() } catch (_: SocketException) { break }
            // A client that hangs up early ends only its own request.
            try { client.use { answer(it) } } catch (_: IOException) { continue }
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
        val job = JSONObject().put("jobId", "j1").put("id", watch.acquireId).put("status", jobStatus)
        if (audioSave) job.put("music", JSONObject().put("title", watch.title))
        val reply = when (head.toString().substringBefore(" HTTP/")) {
            "POST /v1/acquire" -> job.also { saves.incrementAndGet() }
            "GET /v1/jobs" -> JSONObject().put("jobs", if (restored || saves.get() > 0) JSONArray().put(job) else JSONArray())
            else -> null
        }
        if (reply != null && jobStatus == "done" && (restored || saves.get() > 0)) doneListed = true
        val body = (reply ?: JSONObject().put("error", "not in this test")).toString().toByteArray()
        val status = if (reply == null) "404 Not Found" else "200 OK"
        val header = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
            "Connection: close\r\n\r\n"
        client.getOutputStream().apply {
            write(header.toByteArray() + body)
            flush()
        }
    }

    // The library of the engine. The engine marks a save done only after the item of the save is in its library, so a
    // search that starts after the relay showed job j1 as done finds the item of j1, unless the user removed it since.
    // libraryBefore holds the other items. While a test holds searches, a search waits for its gate. With searchFails,
    // a search fails.
    @Volatile private var removed = false
    @Volatile private var searchFails = false
    private var libraryBefore: List<Entry> = emptyList()
    private var searchGate: CompletableDeferred<Unit>? = null

    private suspend fun searchTheLibrary(): List<Entry> {
        val afterDone = doneListed
        searchGate?.await()
        if (searchFails) throw IOException("the engine did not answer")
        return if (afterDone && !removed) libraryBefore + (if (audioSave) audioCopy else videoItem) else libraryBefore
    }

    // Library searches that start from now on wait until the test completes the returned gate.
    private fun holdSearches() = CompletableDeferred<Unit>().also { searchGate = it }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    // The engine runs the relay above.
    @Before fun useTheRelay() {
        @Suppress("UNCHECKED_CAST")
        (model.field("_apiUrl") as MutableStateFlow<String?>).value = "http://127.0.0.1:${relay.localPort}"
    }

    @After fun closeTheRelay() {
        relay.close()
        relayThread.join(3_000)
    }

    // The model goes on after each answer of the relay on the main looper, which runs only when the test runs it.
    private fun waitFor(what: String, done: () -> Boolean) {
        repeat(500) {
            shadowOf(Looper.getMainLooper()).idle()
            if (done()) return
            Thread.sleep(10)
        }
        fail("timed out: $what")
    }

    // True when the player shows Saved to PearTube.
    private fun playerSaved(): Boolean? {
        shadowOf(Looper.getMainLooper()).idle()
        return model.activePlayback.value?.external?.saved
    }

    // Renders the video page of the watch result as the TV shows it, runs [check] on it, and closes the page. The tests
    // that call it run with a TV screen, so the page shows its Save buttons.
    private fun onThePage(check: () -> Unit) {
        @Suppress("UNCHECKED_CAST")
        (model.field("_externalVideoWatch") as MutableStateFlow<DiscoverWatchResult?>).value = watch
        val page = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            page.setup().get().setContent {
                TvExternalVideoDetailScreen(
                    model,
                    TvRoute.ExternalVideo(url = watch.webpageUrl, fallbackTitle = watch.title),
                )
            }
            compose.waitForIdle()
            check()
        } finally {
            // Also after a failed assertion.
            page.destroy()
        }
    }

    // True when the video page shows [text]: "In PearTube Library" or "Save to PearTube" for the video, "Audio saved"
    // or "Save Audio" for its audio, and "Saving…" while a save of the video runs.
    private fun pageShows(text: String): Boolean = compose.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

    // The URLs whose save request runs now. A tap that starts a save adds its URL at once.
    @Suppress("UNCHECKED_CAST")
    private fun savingUrls() = (model.field("_discoverSavingUrls") as MutableStateFlow<Set<String>>).value

    // A tap on Save to PearTube in the player. Returns when the tap has ended: a save request that it started has its
    // answer.
    private fun tapSaveInThePlayer() {
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap ended") { watch.webpageUrl !in savingUrls() }
    }

    // Save to PearTube in the player. The relay takes the save as job j1, and the TV reads the job list.
    private fun saveFromThePlayer() {
        model.saveActiveExternalStream(target = "local")
        waitFor("the TV read job j1") { model.acquireJobs.value.any { it.jobId == "j1" } }
    }

    private fun readTheJob(what: String, status: (com.peartube.app.AcquireJob) -> Boolean) {
        model.refreshAcquireJobs()
        waitFor("the TV read the $what job") { model.acquireJobs.value.any { it.jobId == "j1" && status(it) } }
    }

    // The library screen loads the library list; the list holds libraryBefore.
    private fun showTheLibrary() {
        model.retryLibrary()
        waitFor("the library list is on screen") { model.entries.value == libraryBefore }
    }

    // An audio save on the web keeps the acquire id of the video, and the engine keeps its music tags on the library
    // item of such an audio copy. The library item of the video has no music tags.
    private val audioCopy = Entry(
        key = "b".repeat(64), id = watch.acquireId, title = watch.title, size = 1L, sha256 = "", local = true,
        streamUrl = "/v1/stream/audio", music = MusicMeta(title = watch.title),
    )
    private val videoItem = audioCopy.copy(key = "c".repeat(64), streamUrl = "/v1/stream/video", music = null)
    private val otherVideo = videoItem.copy(
        key = "d".repeat(64), id = "clip:0123456789abcdef", title = "Another video", streamUrl = "/v1/stream/other",
    )

    // Watch Now on the video page plays the video again while the player's save of it runs. The new player must
    // show Saved to PearTube, and a tap on that button must not start a second job.
    @Test fun replayWhileThePlayerSaveRunsShowsSaved() {
        model.playExternalVideoStream(watch)
        assertEquals("before the save", false, playerSaved())
        saveFromThePlayer()

        model.playExternalVideoStream(watch)
        assertEquals("while the job downloads", true, playerSaved())
        tapSaveInThePlayer()
        assertEquals("saves after a tap on Saved to PearTube", 1, saves.get())
    }

    // Save to PearTube in the player starts a save. When the download fails, the player offers Save again.
    @Test fun playerOffersSaveAgainWhenItsSaveFails() {
        model.playExternalVideoStream(watch)
        saveFromThePlayer()
        assertEquals("while the job downloads", true, playerSaved())

        jobStatus = "failed"
        model.refreshAcquireJobs()
        waitFor("the TV read the failed job") { model.acquireJobs.value.any { it.jobId == "j1" && it.isFailed } }
        assertEquals("after the download failed", false, playerSaved())
    }

    // After a restart, the engine runs an unfinished save of the video again, and the TV reads the job list when it
    // finds the engine. The TV must read the list again until that job ends. When the download fails, the player
    // offers Save again, and a tap on it starts a new save.
    @Test fun playerOffersSaveAgainWhenARestoredSaveFails() {
        restored = true
        model.refreshAcquireJobs()
        waitFor("the TV read the restored job") { model.acquireJobs.value.any { it.jobId == "j1" } }
        model.playExternalVideoStream(watch)
        assertEquals("while the restored job downloads", true, playerSaved())

        jobStatus = "failed"
        shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
        waitFor("the player offers Save again after the restored download failed") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // An audio save on the web keeps the acquire id of the video, and the relay matches library items by title too,
    // so an audio copy of the video in the library sets inLibrary of the watch result. With no save and no library
    // item of the video, a tap on Save in the player must save the video.
    @Test fun tapSavesTheVideoWhenOnlyAnAudioCopyIsInTheLibrary() {
        libraryBefore = listOf(audioCopy)
        showTheLibrary()
        model.playExternalVideoStream(watch.copy(inLibrary = true))
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // While an audio save of the video runs, its job has the acquire id of the video. A tap on Save in the player must
    // still save the video.
    @Test fun tapSavesTheVideoWhileAnAudioSaveOfItRuns() {
        restored = true
        audioSave = true
        model.refreshAcquireJobs()
        waitFor("the TV read the audio save") { model.acquireJobs.value.any { it.jobId == "j1" && it.isActive } }
        model.playExternalVideoStream(watch)
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // A1. After a restart, the engine lists a save of the video that is done, and the TV has no save of it. The library
    // can lag behind the job list, so only a library search that starts after the TV read that list shows whether the
    // video is in the library. A tap on Save before that search ends must not start a second save. The search shows
    // the video: the player stays on Saved, and a tap still starts no save.
    @Test fun tapOnARestoredDoneSaveWaitsForAFreshLibraryList() {
        restored = true
        jobStatus = "done"
        val freshList = holdSearches()
        model.refreshAcquireJobs()
        waitFor("the TV read the done job") { model.acquireJobs.value.any { it.jobId == "j1" && it.isDone } }
        model.playExternalVideoStream(watch)
        tapSaveInThePlayer()
        assertEquals("saves after a tap before the fresh library list", 0, saves.get())
        assertEquals("before the fresh library list", true, playerSaved())

        freshList.complete(Unit)
        waitFor("the fresh library list showed the video") { videoItem in model.entries.value }
        assertEquals("while the library shows the video", true, playerSaved())
        tapSaveInThePlayer()
        assertEquals("saves after a tap on Saved", 0, saves.get())
    }

    // B1. After a restart, the engine lists a save of the video that is done, but the user removed the video since.
    // The library search that starts after the TV read that list has no video: the player offers Save, and a tap saves
    // the video.
    @Test fun playerOffersSaveWhenARestoredDoneSaveLeftTheLibrary() {
        restored = true
        jobStatus = "done"
        removed = true
        readTheJob("done") { it.isDone }
        model.playExternalVideoStream(watch)
        waitFor("the player offers Save") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // A2. The player's save of the video ends while the library list holds only an audio copy with the acquire id of
    // the video. A tap on Save before a library search that started after the TV read the done job ends must not start
    // a second save. That search shows the video, and the player stays on Saved.
    @Test fun tapAfterThePlayerSaveEndsWaitsForAFreshLibraryList() {
        libraryBefore = listOf(audioCopy)
        showTheLibrary()
        model.playExternalVideoStream(watch)
        saveFromThePlayer()

        val freshList = holdSearches()
        jobStatus = "done"
        readTheJob("done") { it.isDone }
        tapSaveInThePlayer()
        assertEquals("saves after a tap before the fresh library list", 1, saves.get())
        assertEquals("before the fresh library list", true, playerSaved())

        freshList.complete(Unit)
        waitFor("the fresh library list showed the video") { videoItem in model.entries.value }
        assertEquals("while the library shows the video", true, playerSaved())
        tapSaveInThePlayer()
        assertEquals("saves after a tap on Saved", 1, saves.get())
    }

    // B2. A save of the video ends while the TV follows its job, but the user removed the video before the TV saw it in
    // the library, on another device or on the web. The library search that starts after the TV read the done job has
    // no video, also when its list equals the list that the TV shows already: the player offers Save again, and a tap
    // saves the video.
    @Test fun playerOffersSaveAgainWhenTheVideoLeftBeforeTheTvSawIt() {
        restored = true
        model.refreshAcquireJobs()
        waitFor("the TV read the running job") { model.acquireJobs.value.any { it.jobId == "j1" && it.isActive } }
        model.playExternalVideoStream(watch)
        assertEquals("while the job downloads", true, playerSaved())

        removed = true
        jobStatus = "done"
        model.refreshAcquireJobs()
        waitFor("the TV read the done job") { model.acquireJobs.value.any { it.jobId == "j1" && it.isDone } }
        waitFor("the player offers Save again") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // B3. A save of the video ends after the user removed the video, and the fresh library list holds an audio copy
    // with the acquire id of the video. The audio copy is not the video: the player offers Save again, and a tap saves
    // the video.
    @Test fun playerOffersSaveAgainWhenTheFreshListHoldsOnlyAnAudioCopy() {
        libraryBefore = listOf(audioCopy)
        restored = true
        readTheJob("running") { it.isActive }
        model.playExternalVideoStream(watch)
        assertEquals("while the job downloads", true, playerSaved())

        removed = true
        jobStatus = "done"
        readTheJob("done") { it.isDone }
        waitFor("the fresh library list is on screen") { model.entries.value == listOf(audioCopy) }
        waitFor("the player offers Save again") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // The library search after the done read returns a list equal to the list on screen, without the video. That list
    // is the answer, though the list on screen does not change: the player offers Save again, and a tap saves the
    // video.
    @Test fun aFreshListEqualToTheListOnScreenDecidesToo() {
        libraryBefore = listOf(otherVideo)
        showTheLibrary()
        restored = true
        readTheJob("running") { it.isActive }
        model.playExternalVideoStream(watch)
        assertEquals("while the job downloads", true, playerSaved())

        removed = true
        jobStatus = "done"
        readTheJob("done") { it.isDone }
        waitFor("the player offers Save again") { playerSaved() == false }
        assertEquals("the list on screen", listOf(otherVideo), model.entries.value)
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // Once a fresh library list showed the video, the library list alone decides: when the video leaves the library,
    // the player offers Save again, and a tap saves the video.
    @Test fun playerOffersSaveAgainWhenTheVideoLeavesTheLibrary() {
        restored = true
        jobStatus = "done"
        model.refreshAcquireJobs()
        waitFor("the fresh library list showed the video") { videoItem in model.entries.value }
        model.playExternalVideoStream(watch)
        assertEquals("while the library shows the video", true, playerSaved())

        removed = true
        model.retryLibrary()
        waitFor("the player offers Save again") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // The link flow fetches a library list and shows it when the link is saved. A list whose fetch started before the
    // TV read the done job can go on screen after that read. It cannot show whether the video is in the library, so
    // the save waits for the fresh list.
    @Test fun aLibraryListFetchedBeforeTheDoneReadDecidesNothing() {
        libraryBefore = listOf(otherVideo)
        restored = true
        jobStatus = "done"
        val loader = model.field("library") as TvLibraryLoader
        val linkFetch = loader.mark()
        val freshList = holdSearches()
        readTheJob("done") { it.isDone }
        model.playExternalVideoStream(watch)
        runBlocking { loader.apply(listOf(otherVideo), since = linkFetch) }
        assertEquals("the list of the link flow", listOf(otherVideo), model.entries.value)
        tapSaveInThePlayer()
        assertEquals("saves after a tap with the list of the link flow", 0, saves.get())
        assertEquals("with the list of the link flow", true, playerSaved())

        freshList.complete(Unit)
        waitFor("the fresh library list showed the video") { videoItem in model.entries.value }
        assertEquals("while the library shows the video", true, playerSaved())
    }

    // The library search after the done read fails. The save waits: a tap starts no save. The TV searches again at
    // the next read of the job list, and that list decides.
    @Test fun aFailedLibrarySearchKeepsTheSaveUntilASearchDecides() {
        restored = true
        jobStatus = "done"
        removed = true
        searchFails = true
        model.refreshAcquireJobs()
        waitFor("the library search failed") { model.libraryLoad.value.failed }
        model.playExternalVideoStream(watch)
        tapSaveInThePlayer()
        assertEquals("saves after a tap after the failed search", 0, saves.get())
        assertEquals("after the failed search", true, playerSaved())

        searchFails = false
        shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
        waitFor("the player offers Save again") { playerSaved() == false }
        jobStatus = "downloading"
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // The video page shows the state of the player (A1): a restored done save of the video counts as in the library
    // before the fresh library list, and after it while the list holds the video. Its audio is another item.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageShowsARestoredDoneSaveInTheLibrary() {
        restored = true
        jobStatus = "done"
        val freshList = holdSearches()
        readTheJob("done") { it.isDone }
        onThePage {
            assertTrue("video, before the fresh library list", pageShows("In PearTube Library"))
            assertTrue("audio, before the fresh library list", pageShows("Save Audio"))

            freshList.complete(Unit)
            waitFor("the fresh library list showed the video") { videoItem in model.entries.value }
            assertTrue("video, in the library", pageShows("In PearTube Library"))
        }
    }

    // The video page shows the state of the player (B1): the fresh library list lacks the video of a restored done
    // save, so the page offers Save to PearTube, and a tap on that button saves the video.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageOffersSaveWhenTheFreshListLacksTheVideo() {
        restored = true
        jobStatus = "done"
        removed = true
        readTheJob("done") { it.isDone }
        onThePage {
            waitFor("the page offers Save to PearTube") { pageShows("Save to PearTube") }
            jobStatus = "downloading"
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the tap on Save reached the relay") { saves.get() == 1 }
            waitFor("the page shows the save") { pageShows("Saving…") }
        }
    }
}
