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
import java.util.Collections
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
    // list (holdList): the relay makes that list when the read arrives, and sends it when the test lets it.
    // Asked for one job (GET /v1/jobs/{id}), the relay answers with that job as the engine holds it: from engineJobs,
    // or from the jobs that its job lists show while engineJobs is null. It answers 404 when it holds no such job, as
    // the engines do. lookups counts these requests, askedFor holds the jobs that they ask for, and lookupLists the
    // number of job lists that the relay had served when each arrived. lookupsNow counts the requests that wait for
    // their answer now, and mostLookupsAtOnce the most that waited at once. With lookupFails, the relay answers these
    // requests with an error, as when the engine does not answer them. A test can hold save requests and these
    // answers (holdSaves, holdAnswers). With saveFails, the relay takes a save and then answers it with an error.
    private val relay = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    private val saves = AtomicInteger()
    @Volatile private var jobStatus = "downloading"
    @Volatile private var restored = false
    @Volatile private var audioSave = false
    @Volatile private var jobs: List<JSONObject>? = null
    @Volatile private var engineJobs: List<JSONObject>? = null
    @Volatile private var saveFails = false
    @Volatile private var saveGate: CountDownLatch? = null
    @Volatile private var answerGate: CountDownLatch? = null
    @Volatile private var lookupFails = false
    @Volatile private var listReply: JSONObject? = null
    private val listGates = ConcurrentHashMap<Int, CountDownLatch>()
    private val lists = AtomicInteger()
    private val lookups = AtomicInteger()
    private val askedFor: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val lookupLists: MutableList<Int> = Collections.synchronizedList(mutableListOf())
    private val lookupsNow = AtomicInteger()
    private val mostLookupsAtOnce = AtomicInteger()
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
        val j1 = job("j1", jobStatus, audio = audioSave)
        val request = head.toString().substringBefore(" HTTP/")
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
            request.startsWith("GET /v1/jobs/") -> {
                // The answer is the job as the engine holds it when the request arrives. The count of lookups grows
                // last, so a test that sees it grow sees the other records of the request too.
                val jobId = request.removePrefix("GET /v1/jobs/")
                val held = oneJob(jobId, j1)
                askedFor += jobId
                lookupLists += lists.get()
                mostLookupsAtOnce.accumulateAndGet(lookupsNow.incrementAndGet()) { a, b -> maxOf(a, b) }
                lookups.incrementAndGet()
                answerGate?.await(10, TimeUnit.SECONDS)
                lookupsNow.decrementAndGet()
                if (lookupFails) {
                    return respond(client, "503 Service Unavailable", JSONObject().put("error", "no answer"))
                }
                held ?: return respond(client, "404 Not Found", JSONObject().put("error", "not found"))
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

    // The jobs that the job lists show: [set], the jobs that the test set, or else j1 after a save or a restart.
    private fun listed(set: List<JSONObject>?, j1: JSONObject): List<JSONObject> =
        set ?: if (restored || saves.get() > 0) listOf(j1) else emptyList()

    // Job list [number].
    private fun jobList(j1: JSONObject, number: Int): JSONArray {
        val set = jobs ?: return JSONArray(listed(null, j1))
        return JSONArray(set + job("list-$number", "failed", id = otherVideo.id))
    }

    // The job jobId as the engine holds it, or null when it holds no such job.
    private fun oneJob(jobId: String, j1: JSONObject): JSONObject? =
        (engineJobs ?: listed(jobs, j1)).firstOrNull { it.getString("jobId") == jobId }

    // Save requests that reach the relay from now on wait until the test counts down the returned gate.
    private fun holdSaves() = CountDownLatch(1).also { saveGate = it }

    // Answers for one job wait from now on until the test counts down the returned gate.
    private fun holdAnswers() = CountDownLatch(1).also { answerGate = it }

    // The answer to read [number] of the job list waits until the test counts down the returned gate.
    private fun holdList(number: Int) = CountDownLatch(1).also { listGates[number] = it }

    // The library of the engine. The engine marks a save done only after the item of the save is in its library, so a
    // search that starts after the relay showed job j1 as done finds the item of j1, unless the user removed it since.
    // libraryBefore holds the other items. While a test holds searches, a search waits for its gate. With searchFails,
    // a search fails. The jobs that a test sets add no item: that test sets libraryBefore.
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

    // The jobs that the saves of the TV follow now.
    private fun followedJobs(): List<String> =
        model.saves.value.running.values.mapNotNull { (it as? TvSave.Running)?.jobId }

    // Lets the TV act for about 1.5 s on what it read, or until [changed] holds. A TV that changes its saves after a
    // reply of the relay has, by then, the answers to the requests that the reply made it send. [changed] reads the
    // model only: a check of the page renders it, and rendering can move the clock of the TV, so a poll could run.
    private fun letTheTvSettle(changed: () -> Boolean) {
        repeat(150) {
            shadowOf(Looper.getMainLooper()).idle()
            if (changed()) return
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

    // Lets [ms] milliseconds pass on the TV, and returns when the TV has applied the job list of its next poll.
    private fun pollAfter(ms: Long) {
        val next = lists.get() + 1
        shadowOf(Looper.getMainLooper()).idleFor(ms, TimeUnit.MILLISECONDS)
        waitFor("the TV polled the job list") { listApplied(next) }
    }

    // Lets the TV poll the job list every 2 s until [count] lookups of job j1 reached the relay. The TV starts a
    // lookup of a job only after the one before ended, and applies the answer of each lookup as it ends: by then, the
    // TV has applied the answers of all lookups before the last.
    private fun pollUntilLookups(count: Int) {
        repeat(5) { if (lookups.get() < count) pollAfter(2_000) }
        waitFor("$count lookups of j1") { lookups.get() >= count }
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
            jobStatus = "downloading"
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the tap on Save reached the relay") { saves.get() == 1 }
            waitFor("the page shows the save") { pageShows("Saving…") }
        }
    }

    // The save request returned job j1, and the engine holds j1 running, but its job lists do not show j1 yet. A list
    // without j1 does not end the save while the engine holds j1: after the answer of the engine about j1, the page
    // shows Saving…, and a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageShowsASaveWhoseJobTheJobListsDoNotShowYet() {
        jobs = emptyList()
        engineJobs = listOf(job("j1", "downloading"))
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("a job list without j1")
            pollUntilLookups(2)
            assertTrue("after the answer that j1 runs", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while the save runs", 1, saves.get())
        }
    }

    // Once a job list showed job j1 running, a list without j1 makes the TV ask the engine for j1, and the engine
    // holds no job j1: the job ended and the engine forgot it. The save then waits for a library list from a search
    // that started after that answer: until that list, the page shows the video in the library, and a tap starts no
    // save. That list has no video: the page offers Save again.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageWaitsForAFreshLibraryListWhenTheJobLeftTheJobList() {
        jobs = listOf(job("j1", "downloading"))
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")
            assertTrue("while j1 runs", pageShows("Saving…"))

            val freshList = holdSearches()
            jobs = emptyList()
            readJobs("a job list without j1")
            waitFor("the page shows the video in the library before the fresh library list") {
                pageShows("In PearTube Library")
            }
            tapSaveOnThePage()
            assertEquals("saves after a tap before the fresh library list", 1, saves.get())

            freshList.complete(Unit)
            waitFor("the page offers Save to PearTube") { pageShows("Save to PearTube") }
        }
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

    // The engine finished save j1 at once, and the user dismissed its job before the TV read a job list. No job list
    // shows j1, and the engine holds no job j1 when the TV asks for it: the save waits for a library list from a search
    // that started after that answer. That list holds the video, so the page shows it in the library. The user then
    // removes the video: the page offers Save to PearTube again, and a tap saves the video once.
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
        jobs = listOf(job("j1", "downloading"))
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")

            jobs = listOf(job("j2", "downloading"))
            readJobs("a job list with j2 running and without j1")
            waitFor("the save of j1 ended, and a library list decided it") {
                "j1" !in followedJobs() && !model.saves.value.awaitsLibrary
            }
            assertTrue("while j2 runs", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j2 runs", 1, saves.get())
        }
    }

    // The engine restored job s1, a Soulseek save of the video: Soulseek keeps its jobs on disk. A job list showed s1
    // running. Then the engine starts its providers again, as after the account link reopened the node: until they
    // run, the job lists of the engine, and its answer for a job, leave out every provider job, s1 too. A job list
    // without s1 then ends nothing: the page goes on showing Saving…, and a tap starts no save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsASoulseekSaveThatAJobListLeavesOutWhileTheProvidersStart() {
        jobs = listOf(job("s1", "transferring", plugin = "soulseek"))
        readJobs("the restored Soulseek save")
        onThePage {
            assertTrue("while s1 runs", pageShows("Saving…"))

            jobs = emptyList()
            readJobs("a job list without s1")
            letTheTvSettle { "s1" !in followedJobs() }
            assertEquals("the jobs that saves follow after a job list without s1", listOf("s1"), followedJobs())
            assertTrue("after a job list without s1", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while s1 runs", 0, saves.get())
        }
    }

    // The save request returned j1, and a job list showed j1 running. Then the engine forgot j1, but the replies to the
    // next reads of the job list are no job lists: no jobs, jobs that are no list, a job that is no object, provider
    // jobs that are no list. Such a reply shows nothing about j1: the page goes on showing Saving…, and a tap starts
    // no second save. Then a job list that holds no job ends the save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsTheSaveWhenAReplyToAJobListReadIsNoJobList() {
        jobs = listOf(job("j1", "downloading"))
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
            )
            for (reply in replies) {
                listReply = reply
                val read = lists.get() + 1
                model.refreshAcquireJobs()
                waitFor("the relay answered $reply") { lists.get() >= read }
                letTheTvSettle { "j1" !in followedJobs() }
                assertEquals("the jobs that saves follow after the reply $reply", listOf("j1"), followedJobs())
                assertTrue("after the reply $reply", pageShows("Saving…"))
                tapSaveOnThePage()
                assertEquals("saves after a tap after the reply $reply", 1, saves.get())
            }

            listReply = JSONObject().put("jobs", JSONArray())
            model.refreshAcquireJobs()
            waitFor("the page offers Save to PearTube after a job list with no job") { pageShows("Save to PearTube") }
        }
    }

    // The TV reads the job list, and then the user taps Save, and the engine takes the save as j1. The list from that
    // first read has no job of the video and arrives only after the save request returned j1: that read started
    // before the save, so its list shows nothing about j1. The page goes on showing Saving…, and a tap starts no
    // second save. The list from the read that started after the save has no j1 either: the engine forgot j1, and the
    // page offers Save again.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun aJobListFromAReadBeforeTheSaveEndsNothing() {
        jobs = emptyList()
        val first = lists.get() + 1
        val beforeTheSave = holdList(first)
        val afterTheSave = holdList(first + 1)
        onThePage {
            model.refreshAcquireJobs()
            waitFor("the TV read the job list before the save") { lists.get() == first }
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            waitFor("the TV read the job list after the save") { lists.get() == first + 1 }

            // The TV applies a job list to its saves before it shows the jobs of the list, and the list after the save
            // stays held: nothing but the list from before the save can have changed the save here.
            beforeTheSave.countDown()
            waitFor("the TV applied the list from before the save") { listApplied(first) }
            assertEquals("the jobs that saves follow after the list from before the save", listOf("j1"), followedJobs())
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())

            afterTheSave.countDown()
            waitFor("the page offers Save to PearTube after the list from after the save") {
                pageShows("Save to PearTube")
            }
        }
    }

    // A job list without j1 makes the TV ask the engine for job j1, and the engine answers that it holds no job j1.
    // Before that answer arrives, a newer job list shows j1 running, so the late answer changes nothing. The next job
    // list again lacks j1, so the TV asks again, and the engine now holds j1 running: the page goes on showing
    // Saving…, and a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageKeepsASaveWhenANotFoundAnswerArrivesAfterANewerJobList() {
        jobs = listOf(job("j1", "downloading"))
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")

            val answer = holdAnswers()
            engineJobs = emptyList()
            jobs = emptyList()
            model.refreshAcquireJobs()
            waitFor("the TV asked the engine for j1") { lookups.get() == 1 }
            jobs = listOf(job("j1", "downloading"))
            readJobs("a newer job list with j1 running")

            jobs = emptyList()
            engineJobs = listOf(job("j1", "downloading"))
            answer.countDown()
            readJobs("a job list without j1 after the late answer")
            pollUntilLookups(2)
            assertTrue("after the late answer", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())
        }
    }

    // The engine holds job j1 running, but its job lists do not show j1. While the TV waits for the answer of the
    // engine about j1, more job lists without j1 arrive: the TV applies each one at once and does not ask for j1 again.
    // Then the engine answers that it holds j1: the page goes on showing Saving…, and a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageAsksForAJobOnceWhileTheEngineHasNotAnsweredForIt() {
        jobs = emptyList()
        engineJobs = listOf(job("j1", "downloading"))
        val answer = holdAnswers()
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            model.refreshAcquireJobs()
            waitFor("the TV asked the engine for j1") { lookups.get() >= 1 }
            repeat(3) { readJobs("a job list without j1 while the TV waits for the answer about j1") }
            assertEquals("lookups of j1 while one runs", 1, lookups.get())

            answer.countDown()
            pollUntilLookups(2)
            assertTrue("after the answer", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())
        }
    }

    // The engine finished save j1 and the user dismissed its job before the TV read a job list, but the engine does
    // not answer when the TV asks for j1. The page goes on showing Saving…, a tap starts no second save, and while the
    // TV polls the job list every 2 s, it waits longer before each next lookup of j1: 2 s after the first lookup ends,
    // and twice that time after each next one. Then the engine answers again: it holds no job j1, so the next lookup
    // ends the save, and the page shows the video in the library.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageAsksLessOftenForAJobThatTheEngineDoesNotAnswerFor() {
        jobs = emptyList()
        lookupFails = true
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("a job list without j1")
            waitFor("the TV asked the engine for j1") { lookups.get() == 1 }
            assertTrue("after a lookup that failed", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while the engine does not answer for j1", 1, saves.get())

            // The TV asks again about 2 s, 6 s, 14 s and 30 s after the first lookup, and then not before 62 s. A
            // lookup can reach the relay after the TV applied the job list that started it, so the test counts the
            // lookups of the whole minute.
            repeat(30) { pollAfter(2_000) }
            assertEquals("lookups of j1 in 1 min, with the job lists $lookupLists", 5, lookups.get())

            lookupFails = false
            libraryBefore = listOf(videoItem)
            val asked = lookups.get()
            repeat(30) { if (lookups.get() == asked) pollAfter(2_000) }
            waitFor("the page shows the video in the library") { pageShows("In PearTube Library") }
        }
    }

    // The save request returns j1, and the job list that the TV reads then does not show j1, so the TV asks the engine
    // for j1. The engine holds j1 running but does not answer yet: the TV applies that job list before the answer, so
    // a job that the engine does not answer for holds back no job list. Then the engine answers: the page goes on
    // showing Saving…, and a tap starts no second save.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageAppliesTheJobListThatMadeItAskForAJobBeforeTheAnswer() {
        jobs = emptyList()
        engineJobs = listOf(job("j1", "downloading"))
        val answer = holdAnswers()
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            waitFor("the TV asked the engine for j1") { lookups.get() == 1 }
            // The TV read no job list since the one that made it ask for j1.
            val asking = lists.get()
            waitFor("the TV applied job list $asking before the answer about j1") { listApplied(asking) }
            assertEquals("lookups that wait for their answer", 1, lookupsNow.get())

            answer.countDown()
            pollUntilLookups(2)
            assertTrue("after the answer", pageShows("Saving…"))
            tapSaveOnThePage()
            assertEquals("saves after a tap while j1 runs", 1, saves.get())
        }
    }

    // The job lists show twelve saves of other videos that run, and then stop showing them. The engine still holds
    // the twelve jobs running, and answers the lookups only when the test lets it: at most four lookups wait for their
    // answer at once, also while the TV polls the job list. Each time the engine answers the four, the TV asks for
    // four jobs that it did not ask for yet, until it has asked for all twelve: no job waits for its first lookup
    // while the TV asks for another job again.
    @Test fun tvAsksForAtMostFourJobsAtATime() {
        val others = (1..12).map { job("o$it", "downloading", id = "clip:other$it") }
        jobs = others
        readJobs("twelve saves of other videos that run")
        engineJobs = others
        jobs = emptyList()
        var answers = holdAnswers()
        model.refreshAcquireJobs()
        waitFor("the TV asked the engine for four jobs") { lookups.get() >= 4 }
        repeat(2) { pollAfter(2_000) }
        assertEquals("lookups while four wait for their answer", 4, lookups.get())

        for (asked in listOf(8, 12)) {
            val held = answers
            answers = holdAnswers()
            held.countDown()
            repeat(5) { if (lookups.get() < asked) pollAfter(2_000) }
            waitFor("$asked lookups") { lookups.get() >= asked }
            repeat(2) { pollAfter(2_000) }
            assertEquals("lookups while four wait for their answer", asked, lookups.get())
            assertEquals("jobs that the TV asked for, in $asked lookups", asked, askedFor.size)
        }
        answers.countDown()
        assertEquals("the most lookups that waited for their answer at once", 4, mostLookupsAtOnce.get())
    }

    // The engine finished save j1 and the user dismissed its job before the TV read a job list, and the engine does
    // not answer when the TV asks for j1: the TV waits longer before each next lookup, and 1 min after the sixth.
    // While the seventh lookup waits for its answer, a job list shows j1 running again, and the next one does not.
    // That lookup then fails too, but j1 starts over: the TV asks for j1 again within a few polls, not after 1 min.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageAsksForAJobSoonWhenItLeftTheJobListAgainDuringALookup() {
        jobs = emptyList()
        lookupFails = true
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            waitFor("the TV asked the engine for j1") { lookups.get() == 1 }
            repeat(60) { if (lookups.get() < 6) pollAfter(2_000) }
            waitFor("six lookups of j1, the last one answered") { lookups.get() == 6 && lookupsNow.get() == 0 }

            val answer = holdAnswers()
            repeat(40) {
                if (lookups.get() == 6) {
                    val next = lists.get() + 1
                    shadowOf(Looper.getMainLooper()).idleFor(2_000, TimeUnit.MILLISECONDS)
                    waitFor("the TV polled the job list or asked for j1") {
                        listApplied(next) || lookups.get() == 7
                    }
                }
            }
            waitFor("a seventh lookup of j1") { lookups.get() == 7 }
            jobs = listOf(job("j1", "downloading"))
            readJobs("a job list with j1 running again")
            jobs = emptyList()
            readJobs("a job list without j1 again")

            answer.countDown()
            repeat(3) { if (lookups.get() == 7) pollAfter(2_000) }
            waitFor("a lookup of j1 within 6 s after the seventh failed") { lookups.get() == 8 }
        }
    }

    // Job j1 ran, and then the engine finished it and the user dismissed it. A job list without j1 makes the TV ask
    // the engine for j1, and the engine does not answer yet. 2 s later the TV polls the job list, which does not show
    // j1 either. Then the engine answers that it holds no job j1. No job list showed j1 since the TV asked, so the
    // answer counts: the save waits for a library list, and the page shows the video in the library, without another
    // lookup.
    @Config(qualifiers = "w1280dp-h720dp-land-tvdpi")
    @Test fun pageAppliesALateNotFoundAnswerWhileNewerJobListsStillLackTheJob() {
        jobs = listOf(job("j1", "downloading"))
        onThePage {
            compose.onNodeWithText("Save to PearTube").performClick()
            waitFor("the save request returned j1") { saves.get() == 1 && watch.webpageUrl !in savingUrls() }
            readJobs("j1 running")

            val answer = holdAnswers()
            engineJobs = emptyList()
            jobs = emptyList()
            model.refreshAcquireJobs()
            waitFor("the TV asked the engine for j1") { lookups.get() == 1 }
            pollAfter(2_000)
            libraryBefore = listOf(videoItem)
            answer.countDown()
            waitFor("the page shows the video in the library") { pageShows("In PearTube Library") }
            assertEquals("lookups of j1", 1, lookups.get())
        }
    }
}
