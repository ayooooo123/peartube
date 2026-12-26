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
import org.junit.Assert.assertFalse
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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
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
    // the music tags of an audio save on its job. A test that sets jobs sets each job list itself: the relay lists
    // jobs as they are when the TV reads the list, and then a failed save of another video whose job id counts the
    // lists, list-1, list-2 and so on, so the test sees which list the TV read (readJobs). With listReply, the relay
    // answers each read of the job list with that reply as it is. A test can hold the answer to one read of the job
    // list (holdList): the relay makes that list when the read arrives, and sends it when the test lets it. A test can
    // hold save requests (holdSaves). With saveFails, the relay takes a save and then answers it with an error. When
    // the relay takes a save, it first runs onSave: the engine makes the job of a save only then, and a tap on Save of
    // a video reads the job list before it sends the save request, so a test sets the job of a save there.
    private val relay = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val saves = AtomicInteger()
    @Volatile private var jobStatus = "downloading"
    @Volatile private var restored = false
    @Volatile private var audioSave = false
    @Volatile private var jobs: List<JSONObject>? = null
    @Volatile private var saveFails = false
    @Volatile private var onSave: (() -> Unit)? = null
    @Volatile private var saveGate: CountDownLatch? = null
    @Volatile private var listReply: JSONObject? = null
    private val listGates = ConcurrentHashMap<Int, CountDownLatch>()
    private val lists = AtomicInteger()
    // True once the relay has shown job j1 as done, in the job list or in its answer to a save.
    @Volatile private var doneListed = false
    private val relayThread = thread(isDaemon = true) {
        while (true) {
            val client = try { relay.accept() } catch (_: SocketException) { break }
            // Each request has its own thread, so a request that the test holds holds no other request. A client that
            // hangs up early ends only its own request.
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
        if (request == "POST /v1/acquire") onSave?.invoke()
        val j1 = job("j1", jobStatus, audio = audioSave)
        val reply = when {
            request == "POST /v1/acquire" -> {
                saves.incrementAndGet()
                saveGate?.await(10, TimeUnit.SECONDS)
                if (saveFails) {
                    return respond(client, "500 Internal Server Error", JSONObject().put("error", "the save failed"))
                }
                j1
            }
            request == "GET /v1/jobs" -> {
                // The count comes first, so list n holds jobs as the test set them before it asked for list n.
                val number = lists.incrementAndGet()
                val list = listReply ?: JSONObject().put("jobs", jobList(j1, number))
                listGates[number]?.await(10, TimeUnit.SECONDS)
                list
            }
            else -> null
        }
        if (reply != null && jobStatus == "done" && (restored || saves.get() > 0)) doneListed = true
        val status = if (reply == null) "404 Not Found" else "200 OK"
        respond(client, status, reply ?: JSONObject().put("error", "not in this test"))
    }

    private fun respond(client: Socket, status: String, reply: JSONObject) {
        val body = reply.toString().toByteArray()
        val header = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\n" +
            "Connection: close\r\n\r\n"
        client.getOutputStream().apply {
            write(header.toByteArray() + body)
            flush()
        }
    }

    // A job of the relay: a save of the video unless [id] names another item. An audio save has music tags. [plugin]
    // names the provider that runs the job, as the engine lists it.
    private fun job(
        jobId: String,
        status: String,
        id: String = watch.acquireId,
        audio: Boolean = false,
        plugin: String? = null,
    ): JSONObject = JSONObject().put("jobId", jobId).put("id", id).put("status", status).apply {
        if (audio) put("music", JSONObject().put("title", watch.title))
        if (plugin != null) put("plugin", plugin)
    }

    // The jobs that the job lists show when the test set none: j1 after a save or a restart.
    private fun listed(j1: JSONObject): List<JSONObject> = if (restored || saves.get() > 0) listOf(j1) else emptyList()

    // Job list [number].
    private fun jobList(j1: JSONObject, number: Int): JSONArray {
        val set = jobs ?: return JSONArray(listed(j1))
        return JSONArray(set + job("list-$number", "failed", id = otherVideo.id))
    }

    // Save requests that reach the relay from now on wait until the test counts down the returned gate.
    private fun holdSaves() = CountDownLatch(1).also { saveGate = it }

    // The answer to read [number] of the job list waits until the test counts down the returned gate.
    private fun holdList(number: Int) = CountDownLatch(1).also { listGates[number] = it }

    // The library of the engine. The engine marks a save done only after the item of the save is in its library, so a
    // search that starts after the relay showed job j1 as done finds the item of j1, unless the user removed it since.
    // libraryBefore holds the other items. While a test holds searches, a search waits for its gate. With searchFails,
    // a search fails. The jobs that a test sets add no item: that test sets libraryBefore. The library counts the
    // searches that it answered (searches).
    @Volatile private var removed = false
    @Volatile private var searchFails = false
    private var libraryBefore: List<Entry> = emptyList()
    private var searchGate: CompletableDeferred<Unit>? = null
    private val searches = AtomicInteger()

    private suspend fun searchTheLibrary(): List<Entry> {
        val afterDone = doneListed
        searchGate?.await()
        if (searchFails) throw IOException("the engine did not answer")
        return (if (afterDone && !removed) libraryBefore + (if (audioSave) audioCopy else videoItem) else libraryBefore)
            .also { searches.incrementAndGet() }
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

    // Lets the TV act for about 1.5 s on what it read, or until [changed] holds. A TV that changes its saves after a
    // reply of the relay has, by then, the answers to the requests that the reply made it send. [changed] must not
    // check the page: a check of the page renders it, and rendering can move the clock of the TV, so a poll could run.
    private fun letTheTvSettle(changed: () -> Boolean) {
        repeat(150) {
            shadowOf(Looper.getMainLooper()).idle()
            if (changed()) return
            Thread.sleep(10)
        }
    }

    // Lets the TV act on a job list that it read. A list that ends a save makes the TV search the library at once: this
    // returns once the TV has an answer to a search after the first [searched] searches, or after about 1.5 s when the
    // TV started none. It reads no state of the TV.
    private fun letTheTvDecide(searched: Int) {
        letTheTvSettle { searches.get() > searched }
        repeat(20) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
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

    // A tap on Save to PearTube on the video page: the call of that button. Returns when the tap has ended.
    private fun tapSaveOnThePage() {
        model.saveExternalVideo(url = watch.webpageUrl, title = watch.title)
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

    // The TV reads the job list, and the relay answers jobs. Returns when the TV has applied that list or a newer one.
    private fun readJobs(what: String) {
        val next = lists.get() + 1
        model.refreshAcquireJobs()
        waitFor("the TV read $what") { listApplied(next) }
    }

    // True when the TV has applied job list number [number] or a newer one.
    private fun listApplied(number: Int): Boolean =
        model.acquireJobs.value.any { (it.jobId.removePrefix("list-").toIntOrNull() ?: 0) >= number }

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

    // An audio save of the video from this TV sends its own acquire id, and its library item has music tags.
    private val audioId = TvStateLogic.normalizeDiscoverAcquireId(
        watch.acquireId, watch.title, watch.creator.displayName, watch.webpageUrl, audioOnly = true,
    )
    private val audioItem = audioCopy.copy(key = "e".repeat(64), id = audioId)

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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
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
        onSave = { jobStatus = "downloading" }
        model.saveActiveExternalStream(target = "local")
        waitFor("the tap on Save reached the relay") { saves.get() == 1 }
    }

    // After the user removed the video and saved it again, the engine lists the old done save of the video and the new
    // save that runs, in either order. The new save runs, so the library search after that read, which has no video,
    // does not free the Save button: a tap before the next read of the job list starts no save.
    @Test fun aSaveThatRunsCountsWhenAnOldDoneSaveIsListedFirst() = newSaveBesideAnOldDoneSave(oldFirst = true)

    @Test fun aSaveThatRunsCountsWhenAnOldDoneSaveIsListedLast() = newSaveBesideAnOldDoneSave(oldFirst = false)

    private fun newSaveBesideAnOldDoneSave(oldFirst: Boolean) {
        libraryBefore = listOf(otherVideo)
        removed = true
        val old = job("j0", "done")
        val new = job("j1", "downloading")
        jobs = if (oldFirst) listOf(old, new) else listOf(new, old)
        readJobs("the old done save and the new save")
        showTheLibrary()
        model.playExternalVideoStream(watch)
        tapSaveInThePlayer()
        assertEquals("saves after a tap while the new save runs", 0, saves.get())
        assertEquals("while the new save runs", true, playerSaved())
    }

    // The engine lists a done job until it forgets it. Once a fresh library list decided the video of a done job, the
    // same job list again must not hold the video: the player keeps offering Save, also while a library search runs,
    // and a tap saves the video.
    @Test fun aDoneJobListedAgainAfterTheLibraryDecidedHoldsNothing() {
        removed = true
        jobs = listOf(job("j0", "done"))
        readJobs("the done job")
        model.playExternalVideoStream(watch)
        waitFor("the player offers Save") { playerSaved() == false }

        holdSearches()
        readJobs("the same done job again")
        assertEquals("after the same done job again", false, playerSaved())
        tapSaveInThePlayer()
        assertEquals("saves after a tap on Save", 1, saves.get())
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
            onSave = { jobStatus = "downloading" }
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the tap on Save reached the relay") { saves.get() == 1 }
            waitFor("the page shows the save") { pageShows("Saving…") }
        }
    }

    // Once a job list showed job j1 running, a list without j1 does not tell how the job ended. The page says that the
    // save stopped, also after a library list without the video, and the TV starts no save by itself.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageSaysThatTheSaveStoppedWhenTheJobLeftTheJobList() {
        jobs = emptyList()
        onSave = { jobs = listOf(job("j1", "downloading")) }
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")
            assertTrue("while j1 runs", pageShows("Saving…"))

            val freshList = holdSearches()
            jobs = emptyList()
            readJobs("a job list without j1")
            waitFor("the page says that the save stopped before the fresh library list") {
                pageShows("Save stopped. Retry")
            }
            val searched = searches.get()
            freshList.complete(Unit)
            waitFor("the library answered") { searches.get() > searched }
            assertTrue("after a library list without the video", pageShows("Save stopped. Retry"))
            assertEquals("the TV starts no save by itself", 1, saves.get())
        }
    }

    // A stopped save whose job comes back: the TV shows it by itself, or when the page opens again.
    private fun stopThenBringBack(look: () -> Unit) {
        jobs = emptyList()
        onSave = { jobs = listOf(job("j1", "downloading")) }
        onThePage {
            tapSaveOnThePage()
            readJobs("j1 running")
            jobs = emptyList()
            readJobs("a job list without j1")
            waitFor("the page says that the save stopped") { pageShows("Save stopped. Retry") }
            jobs = listOf(job("j1", "downloading"))
            look()
        }
    }

    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageShowsAStoppedSaveThatRunsAgain() = stopThenBringBack {
        shadowOf(Looper.getMainLooper()).idleFor(31, TimeUnit.SECONDS)
        waitFor("the page shows the save again") { pageShows("Saving…") }
        assertEquals("the TV starts no save by itself", 1, saves.get())
    }

    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun openingThePageLooksForAStoppedSave() {
        stopThenBringBack {}
        onThePage { waitFor("the page shows the save again") { pageShows("Saving…") } }
    }

    // An audio save of the video is its own item: the audio acquire id of this TV, with music tags. While a job of it
    // runs, the page shows Saving audio… on the audio button; once the library list holds its item, Audio saved. The
    // video button offers Save to PearTube all along.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageShowsAnAudioSaveOnTheAudioButtonOnly() {
        jobs = listOf(job("a1", "downloading", id = audioId, audio = true))
        readJobs("the audio save")
        onThePage {
            assertTrue("audio, while its save runs", pageShows("Saving audio…"))
            assertTrue("video, while the audio save runs", pageShows("Save to PearTube"))

            libraryBefore = listOf(audioItem)
            showTheLibrary()
            assertTrue("audio, in the library", pageShows("Audio saved"))
            assertTrue("video, with the audio item in the library", pageShows("Save to PearTube"))
        }
    }

    // The engine finished save j1 at once, and the user dismissed its job before the TV read a job list. The first job
    // list from after the save leaves j1 out: the save waits for a library list from a search that started after that
    // list. That list holds the video, so the page shows it in the library. The user then removes the video: the page
    // offers Save to PearTube again, and a tap saves the video once.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageWaitsForTheLibraryWhenTheEngineForgotTheJobBeforeAJobList() {
        jobs = emptyList()
        val request = holdSaves()
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request reached the relay") { saves.get() == 1 }
            libraryBefore = listOf(videoItem)
            request.countDown()
            waitFor("the save request returned j1") { watch.webpageUrl !in savingUrls() }
            readJobs("a job list without j1")
            waitFor("the page shows the video in the library") { pageShows("In PearTube Library") }
            waitFor("the library list holds the video") { model.entries.value == listOf(videoItem) }

            libraryBefore = emptyList()
            showTheLibrary()
            waitFor("the page offers Save to PearTube") { pageShows("Save to PearTube") }
            tapSaveOnThePage()
            assertEquals("saves after a tap on Save", 2, saves.get())
        }
    }

    // The save request reaches the engine, which starts job j1, and a job list that the TV reads while the request
    // runs shows j1 running. Then the answer to the request fails. j1 still runs: the page goes on showing Saving…, and
    // a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsTheSaveThatAJobListShowedWhenItsSaveRequestFails() {
        jobs = emptyList()
        saveFails = true
        val request = holdSaves()
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request reached the relay") { saves.get() == 1 }
            jobs = listOf(job("j1", "downloading"))
            readJobs("j1 running while the save request runs")
            request.countDown()
            waitFor("the save request failed") { watch.webpageUrl !in savingUrls() }
            assertTrue("after the failed save request", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())
        }
    }

    // The save request returned j1, and a job list showed j1 running. Then a job list leaves j1 out and shows job j2
    // of the same video running: the engine forgot j1, and j2 saves the video again, as a save from another device
    // does. The save of j1 waits for a library list, and that list has no video. j2 still runs: the page shows
    // Saving…, and a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsSavingWhileAnotherJobOfTheVideoRunsAfterItsJobLeftTheJobList() {
        jobs = emptyList()
        onSave = { jobs = listOf(job("j1", "downloading")) }
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")

            val searched = searches.get()
            jobs = listOf(job("j2", "downloading"))
            readJobs("a job list with j2 running and without j1")
            letTheTvDecide(searched)
            assertTrue("while j2 runs", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j2 runs", 1, saves.get())
        }
    }

    // The engine restored job s1, a Soulseek save of the video: Soulseek keeps its jobs on disk. A job list showed s1
    // running. Then the engine starts its providers again, as after the account link reopened the node: until they
    // run, the job lists of the engine leave out every provider job, s1 too. For a minute, a job list without s1 ends
    // nothing: the page goes on showing Saving…, and a tap starts no save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsASoulseekSaveThatAJobListLeavesOutWhileTheProvidersStart() {
        jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
        readJobs("the restored Soulseek save")
        onThePage {
            assertTrue("while s1 runs", pageShows("Saving…"))

            val searched = searches.get()
            jobs = emptyList()
            readJobs("a job list without s1")
            letTheTvDecide(searched)
            assertTrue("after a job list without s1", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while s1 runs", 0, saves.get())
        }
    }

    // A job list showed s1, a Soulseek save of the video, running. Then the user dismissed s1 on another device between
    // two reads of the TV, so the TV never read that s1 ended: the job lists leave s1 out from then on. The save goes
    // on for a minute. After a list 59 s after the first list without s1, the page shows Saving… and a tap starts no
    // save. After a list 61 s after the first one, the save has ended and the page offers Save again. A check of the
    // page can move the clock of the TV a little, so the test checks nothing on the page from the first list without
    // s1 to the list at 59 s.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageOffersSaveAMinuteAfterTheJobListsLeftOutASoulseekJob() {
        jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
        readJobs("s1 running")
        onThePage {
            jobs = emptyList()
            readJobs("a job list without s1")
            shadowOf(Looper.getMainLooper()).idleFor(59, TimeUnit.SECONDS)
            readJobs("a job list without s1, 59 s later")
            assertTrue("59 s after the first job list without s1", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap 59 s after the first job list without s1", 0, saves.get())

            shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
            readJobs("a job list without s1, 61 s after the first one")
            waitFor("the page says that the save stopped a minute after s1 left the job lists") {
                pageShows("Save stopped. Retry")
            }
        }
    }

    // The job lists leave out s1, a Soulseek save of the video, show it running again 50 s later, and leave it out
    // again 100 s after the first list without it: the minute starts over then. Right after that list the page shows
    // Saving…, and a minute later it offers Save again.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageStartsTheMinuteOverWhenAJobListShowsTheSoulseekJobRunningAgain() {
        jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
        readJobs("s1 running")
        onThePage {
            jobs = emptyList()
            readJobs("a job list without s1")
            shadowOf(Looper.getMainLooper()).idleFor(50, TimeUnit.SECONDS)
            jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
            readJobs("s1 running again, 50 s later")
            shadowOf(Looper.getMainLooper()).idleFor(50, TimeUnit.SECONDS)
            jobs = emptyList()
            readJobs("a job list without s1, 100 s after the first one")
            assertTrue("right after s1 left the job lists again", pageShows("Saving…"))

            shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
            readJobs("a job list without s1, 61 s after s1 left the job lists again")
            waitFor("the page says that the save stopped a minute after s1 left the job lists again") {
                pageShows("Save stopped. Retry")
            }
        }
    }

    // A tap saves the video as job j1 of another provider, or of the acquirer: the engine lists such a job from the
    // save on until the user dismisses it. A job list showed j1 running, and the next list leaves j1 out: the save
    // ends at once, the library list has no video, and the page says that the save stopped and offers Retry.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageOffersSaveAtOnceWhenAJobListLeavesOutAJobOfAnotherProvider() {
        jobs = emptyList()
        onThePage {
            for ((round, plugin) in listOf("youtube", "soundcloud", "rumble", "http-acquire").withIndex()) {
                onSave = { jobs = listOf(job("j1", "downloading", plugin = plugin)) }
                tapSaveOnThePage()
                assertEquals("saves after the tap that saves with $plugin", round + 1, saves.get())
                readJobs("j1 of $plugin running")

                jobs = emptyList()
                readJobs("a job list without the $plugin job")
                waitFor("the page offers Retry after a job list without the $plugin job") {
                    pageShows("Save stopped. Retry")
                }
            }
        }
    }

    // An engine restart forgets its jobs, and the library search fails too: nothing shows that the video is saved. The
    // page and the player do not say so. When the library list shows the video after all, the page shows it there.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun aJobThatVanishesIsNotSavedWhileTheLibraryDoesNotAnswer() {
        jobs = emptyList()
        onSave = { jobs = listOf(job("j1", "downloading")) }
        onThePage {
            tapSaveOnThePage()
            readJobs("j1 running")

            searchFails = true
            jobs = emptyList()
            readJobs("a job list without j1")
            letTheTvSettle { false }
            assertFalse("no list shows the video in the library", pageShows("In PearTube Library"))
            assertTrue("the person can try again", pageShows("Save stopped. Retry"))
            assertEquals("the TV starts no save by itself", 1, saves.get())

            searchFails = false
            libraryBefore = listOf(videoItem)
            showTheLibrary()
            waitFor("the page shows the video in the library") { pageShows("In PearTube Library") }
        }
    }

    // As above, the save of s1 ends a minute after the job lists left s1 out, but s1 still runs: the providers took
    // longer than a minute to start. Then they run, and the job lists show s1 again, but the TV no longer reads them.
    // A tap on Save reads the job list before it sends a save request: the save follows s1, and no second save starts.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun tapOnSaveFollowsASoulseekJobThatTheJobListsShowAgainAfterTheMinute() {
        jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
        readJobs("s1 running")
        onThePage {
            jobs = emptyList()
            readJobs("a job list without s1")
            shadowOf(Looper.getMainLooper()).idleFor(61, TimeUnit.SECONDS)
            readJobs("a job list without s1, a minute later")
            waitFor("the page offers Retry") { pageShows("Save stopped. Retry") }
            // The TV reads the job list every 2 s only while it follows a save or a job runs: one more read, and the
            // reads stop.
            shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
            letTheTvSettle { false }
            val reads = lists.get()
            shadowOf(Looper.getMainLooper()).idleFor(4, TimeUnit.SECONDS)
            letTheTvSettle { lists.get() > reads }
            assertEquals("job list reads in the 4 s after the reads stopped", reads, lists.get())

            jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
            tapSaveOnThePage()
            assertEquals("saves after the tap", 0, saves.get())
            assertTrue("after the tap", pageShows("Saving…"))
        }
    }

    // The engine restored s1, a Soulseek save of the video, but it answered the first job list of the TV before its
    // mirror host ran: that list leaves s1 out, so the TV follows no save and reads no more job lists. Then the mirror
    // host runs, and the job lists show s1. A tap on Save of the video reads the job list before it sends a save
    // request: the save follows s1, and neither that tap nor a second one sends a save request.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun tapOnSaveFollowsASoulseekJobThatTheFirstJobListLeftOut() {
        jobs = emptyList()
        readJobs("the first job list, without s1")
        onThePage {
            assertTrue("before the mirror host ran", pageShows("Save to PearTube"))
            shadowOf(Looper.getMainLooper()).idleFor(2, TimeUnit.SECONDS)
            letTheTvSettle { false }
            val reads = lists.get()
            shadowOf(Looper.getMainLooper()).idleFor(4, TimeUnit.SECONDS)
            letTheTvSettle { lists.get() > reads }
            assertEquals("job list reads in 4 s while the TV follows no save", reads, lists.get())

            jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
            tapSaveOnThePage()
            assertEquals("saves after the tap", 0, saves.get())
            assertTrue("after the tap", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a second tap", 0, saves.get())
        }
    }

    // A job list can show a save of the video that runs, but never a save of its audio: a Soulseek job has no music
    // tags. So a tap on Save Audio sends its save request at once: unlike a tap on Save of the video, it reads no job
    // list first.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun tapOnSaveAudioReadsNoJobListBeforeItsSaveRequest() {
        jobs = emptyList()
        audioSave = true
        val readsAtTheSave = AtomicInteger(-1)
        onSave = { readsAtTheSave.set(lists.get()) }
        onThePage {
            val reads = lists.get()
            compose.onNodeWithText("Save Audio").performClick()
            waitFor("the audio save request reached the relay") { saves.get() == 1 }
            assertEquals("job list reads from the tap on Save Audio to its save request", reads, readsAtTheSave.get())
        }
    }

    // The save request returned j1, and a job list showed j1 running. Then the engine forgot j1, but the replies to the
    // next reads of the job list are no job lists: no jobs, jobs that are no list, a job that is no object, provider
    // jobs that are no list or null, a job with no job id and no id. Such a reply shows nothing about j1: the page goes
    // on showing Saving…, and a tap starts no second save. Then a job list that holds no job ends the save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsTheSaveWhenAReplyToAJobListReadIsNoJobList() {
        jobs = emptyList()
        onSave = { jobs = listOf(job("j1", "downloading")) }
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")

            jobs = emptyList()
            val replies = listOf(
                JSONObject(),
                JSONObject().put("jobs", JSONObject()),
                JSONObject().put("jobs", JSONArray().put(1)),
                JSONObject().put("jobs", JSONArray()).put("providerJobs", "none"),
                JSONObject().put("jobs", JSONArray()).put("providerJobs", JSONObject.NULL),
                JSONObject().put("jobs", JSONArray().put(JSONObject())),
            )
            for (reply in replies) {
                listReply = reply
                val read = lists.get() + 1
                val searched = searches.get()
                model.refreshAcquireJobs()
                waitFor("the relay answered $reply") { lists.get() >= read }
                letTheTvDecide(searched)
                assertTrue("after the reply $reply", pageShows("Saving…"))
                tapSaveOnThePage()
                assertEquals("saves after a tap after the reply $reply", 1, saves.get())
            }

            listReply = JSONObject().put("jobs", JSONArray())
            model.refreshAcquireJobs()
            waitFor("the page offers Retry after a job list with no job") { pageShows("Save stopped. Retry") }
        }
    }

    // The user taps Save, and the engine takes the save as j1. While the save request runs, the TV reads the job list.
    // The list from that read has no job of the video and arrives only after the save request returned j1: that read
    // started before the save request returned, so its list shows nothing about j1. The save goes on, and a tap starts
    // no second save. The list from the read that started after the save has no j1 either: the engine forgot j1, and
    // the page offers Save again.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun aJobListFromAReadBeforeTheSaveEndsNothing() {
        jobs = emptyList()
        val request = holdSaves()
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request reached the relay") { saves.get() == 1 }
            val first = lists.get() + 1
            val beforeTheSave = holdList(first)
            val afterTheSave = holdList(first + 1)
            model.refreshAcquireJobs()
            waitFor("the TV read the job list while the save request runs") { lists.get() == first }
            request.countDown()
            waitFor("the save request returned j1") { watch.webpageUrl !in savingUrls() }
            waitFor("the TV read the job list after the save") { lists.get() == first + 1 }

            // The TV applies a job list to its saves before it shows the jobs of the list, and the list after the save
            // stays held: nothing but the list from before the save can have changed the save here.
            beforeTheSave.countDown()
            waitFor("the TV applied the list from before the save") { listApplied(first) }
            assertTrue("after the list from before the save", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())

            afterTheSave.countDown()
            waitFor("the page offers Retry after the list from after the save") {
                pageShows("Save stopped. Retry")
            }
        }
    }
}
