package com.peartube.app

import android.app.Application
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/**
 * AppModel's job list, fed by a stand-in engine's GET /v1/jobs: for each job kind, the answers of an engine that
 * restarts mid-transfer (no jobs yet) or starts slowly (only the acquirer's jobs) never make a running save a
 * finished download. It runs AppModel itself, so it checks whatever reducer AppModel uses.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowNoEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class JobListModelTest {
    @Volatile private var answer = JSONObject().put("jobs", JSONArray())
    private val served = AtomicInteger()
    private val requests = AtomicInteger()
    @Volatile private var acquireReply: JSONObject? = null
    @Volatile private var holdNext = false
    @Volatile private var release: (() -> Unit)? = null
    @Volatile private var holdPoll = false
    @Volatile private var releasePoll: (() -> Unit)? = null
    private val laterPolls = java.util.concurrent.ConcurrentLinkedQueue<() -> Unit>()
    @Volatile private var holdRefreshes = false

    private fun job(jobId: String, plugin: String, status: String) =
        JSONObject().put("jobId", jobId).put("id", "$plugin:album").put("title", "Album").put("plugin", plugin)
            .put("status", status)

    private fun answer(complete: Boolean, vararg jobs: JSONObject) =
        JSONObject().put("jobs", JSONArray(jobs.toList())).put("complete", complete)

    @Test
    fun noRunningSaveIsFinishedByAnAnswerThatLacksIt() = withModel { model ->
        val acquirer = job("http-1", "http-acquire", "done")
        for (kind in listOf("soulseek", "youtube", "soundcloud", "rumble")) {
            for ((case, lacking) in listOf("engine restart" to answer(false), "slow backfill" to answer(false, acquirer))) {
                val jobId = "$kind-${case.replace(' ', '-')}"
                val track = "track:$jobId"
                model.streamingSaveJobs.value = mapOf(track to jobId)
                refresh(model, answer(true, acquirer, job(jobId, kind, "transferring")))
                assertTrue("$kind, $case: listed running", model.acquireJobs.value.any { it.jobId == jobId && it.isActive })
                model.notice.value = null

                refresh(model, lacking)
                assertFalse("$kind, $case: the streamed track is not saved", track in model.streamingSavedKeys.value)
                assertFalse("$kind, $case: no Saved notice (${model.notice.value})", model.notice.value.orEmpty().startsWith("Saved"))
                assertTrue("$kind, $case: the job stays listed", model.acquireJobs.value.any { it.jobId == jobId })

                refresh(model, answer(true, acquirer, job(jobId, kind, "done")))
                assertTrue("$kind, $case: done once an answer shows it", model.acquireJobs.value.any { it.jobId == jobId && it.isDone })
            }
            // A complete answer that lacks the job: it was dismissed or dropped, so it leaves the list, unsaved.
            val jobId = "$kind-gone"
            val track = "track:$jobId"
            model.streamingSaveJobs.value = mapOf(track to jobId)
            refresh(model, answer(true, acquirer, job(jobId, kind, "transferring")))
            model.notice.value = null
            refresh(model, answer(true, acquirer))
            assertFalse("$kind, gone: the job leaves the list", model.acquireJobs.value.any { it.jobId == jobId })
            assertFalse("$kind, gone: the streamed track is not saved", track in model.streamingSavedKeys.value)
            assertFalse("$kind, gone: no Saved notice", model.notice.value.orEmpty().startsWith("Saved"))
        }
    }

    @Test
    fun lockedJobsStayPrivateAndResumePollingOnlyForTheirOwner() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        val running = job("a", "youtube", "transferring")
        val locked = answer(false).put("locked", true)
        model.streamingSaveJobs.value = mapOf("track" to "a")
        refresh(model, answer(true, running))
        refresh(model, locked)
        assertTrue("locked jobs hidden", model.acquireJobs.value.isEmpty())
        assertTrue("locked stream hidden", model.streamingSaveJobs.value.isEmpty())
        answer = answer(true, running)
        shadowOf(Looper.getMainLooper()).idleFor(3, TimeUnit.SECONDS)
        runMain("polling resumes the owner's job") { model.streamingSaveJobs.value["track"] == "a" }
        refresh(model, locked)
        model.status.value = a.copy(channel = "B")
        refresh(model, answer(false, job("b", "rumble", "transferring")))
        assertEquals(listOf("b"), model.acquireJobs.value.map { it.jobId })
        assertTrue("no A association for B", model.streamingSaveJobs.value.isEmpty())
        refresh(model, answer(true))
        assertTrue("unlocked empty list is authoritative", model.acquireJobs.value.isEmpty())
        model.status.value = a
        refresh(model, answer(true, job("a", "youtube", "done")))
        assertTrue("only A gets its completed save", "track" in model.streamingSavedKeys.value)
    }

    @Test
    fun anOldChannelAnswerIsIgnoredEvenBeforeTheFirstNewChannelRequest() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        answer = answer(true, job("a", "youtube", "done"))
        holdNext = true
        model.refreshAcquireJobs()
        runMain("A's answer is held") { release != null }
        model.status.value = a.copy(channel = "B")
        model.notice.value = null
        release!!.invoke()
        release = null
        drainMain()
        assertTrue("no private A rows", model.acquireJobs.value.isEmpty())
        assertEquals(null, model.notice.value)
        refresh(model, answer(true, job("b", "youtube", "done")))
        assertEquals(listOf("b"), model.acquireJobs.value.map { it.jobId })
    }

    @Test
    fun aLateCompletionCannotReplaceAnotherAccountsRunningJob() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        model.streamingSaveJobs.value = mapOf("song-a" to "a")
        refresh(model, answer(true, job("a", "youtube", "transferring")))
        answer = answer(true, job("a", "youtube", "done"))
        holdNext = true
        model.refreshAcquireJobs()
        runMain("A's answer is held") { release != null }
        refresh(model, answer(false).put("locked", true))
        model.status.value = a.copy(channel = "B")
        model.streamingSaveJobs.value = mapOf("song-b" to "b")
        refresh(model, answer(true, job("b", "youtube", "transferring")))
        model.notice.value = null
        release!!.invoke()
        release = null
        drainMain()
        assertEquals(listOf("b"), model.acquireJobs.value.map { it.jobId })
        assertEquals(mapOf("song-b" to "b"), model.streamingSaveJobs.value)
        assertTrue(model.streamingSavedKeys.value.isEmpty())
        assertEquals(null, model.notice.value)
        answer = answer(true, job("b", "youtube", "done"))
        shadowOf(Looper.getMainLooper()).idleFor(3, TimeUnit.SECONDS)
        runMain("B keeps polling and receives its own completion") { "song-b" in model.streamingSavedKeys.value }
        assertEquals(setOf("song-b"), model.streamingSavedKeys.value)
    }

    @Test
    fun rejectionWhileLockedClearsTheOwnersProvisionalSave() = pendingSave(success = false, switch = false)

    @Test
    fun successWhileAnotherAccountIsVisibleOnlyBindsTheOwnersSave() = pendingSave(success = true, switch = true)

    @Test
    fun aBoundSaveMissingFromTheFirstCompleteAnswerStopsPolling() = pendingSave(success = true, switch = false)

    @Test
    fun settingsRestartSettlesRejectedRequest() = settingsRestart(success = false, switch = false)

    @Test
    fun settingsRestartReconcilesSuccessfulRequestWithEmptyReload() = settingsRestart(success = true, switch = false)

    @Test
    fun settingsRestartDoesNotGiveTheOldRequestToAnotherAccount() = settingsRestart(success = true, switch = true)

    private fun settingsRestart(success: Boolean, switch: Boolean) = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        val page = DiscoverWatchResult(id = "page", webpageUrl = "https://example.org/video", acquireId = "clip:abcdef0123456789")
        if (success) acquireReply = job("new-job", "http-acquire", "transferring")
        model.saveDiscoverVideo(page)
        runMain("save was dispatched") { release != null }
        model.save(model.settings.value)
        assertEquals(null, model.status.value)
        release!!.invoke()
        release = null
        drainMain()
        assertEquals(null, model.status.value)
        assertFalse("a restarting engine has no visible provisional save", model.externalSaves.value.pending)
        model.saveDiscoverVideo(page)
        drainMain()
        assertEquals("a restart cannot redispatch the save", 1, requests.get())
        if (switch) {
            model.status.value = a.copy(channel = "B")
            refresh(model, answer(false))
            assertFalse("B never sees A's request", model.externalSaves.value.pending)
            assertTrue(model.acquireJobs.value.isEmpty())
        }
        model.status.value = a
        if (success) {
            refresh(model, answer(false))
            assertEquals("a partial reload preserves the submitted id", "new-job", model.externalSaves.value.jobs.values.singleOrNull()?.jobId)
            model.saveDiscoverVideo(page)
            drainMain()
            assertEquals(1, requests.get())
        }
        refresh(model, answer(true))
        assertFalse("authoritative empty reload clears settled requests", model.externalSaves.value.pending)
        assertTrue(model.externalSaves.value.saved.isEmpty())
        assertTrue(model.discoverSubmittingIds.value.isEmpty())
    }

    private fun pendingSave(success: Boolean, switch: Boolean) = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        val page = DiscoverWatchResult(id = "page", webpageUrl = "https://example.org/video", acquireId = "clip:abcdef0123456789")
        if (success) acquireReply = job("new-job", "http-acquire", "transferring")
        model.saveDiscoverVideo(page)
        runMain("save was dispatched") { release != null }
        refresh(model, answer(false).put("locked", true))
        if (switch) {
            model.status.value = a.copy(channel = "B")
            refresh(model, answer(true))
            model.notice.value = null
        } else {
            refresh(model, answer(true))
            assertTrue("empty list cannot reject an outstanding request", model.externalSaves.value.pending)
            model.saveDiscoverVideo(page)
            drainMain()
            assertEquals("the outstanding request was not dispatched twice", 1, requests.get())
            refresh(model, answer(false).put("locked", true))
        }
        release!!.invoke()
        release = null
        drainMain()
        assertFalse("settlement is private", model.externalSaves.value.pending)
        assertTrue("no stale job", model.acquireJobs.value.isEmpty())
        if (switch) {
            assertEquals(null, model.notice.value)
            model.status.value = a
            refresh(model, answer(true, job("new-job", "http-acquire", "transferring")))
            assertEquals("new-job", model.externalSaves.value.jobs.values.singleOrNull()?.jobId)
            refresh(model, answer(true, job("new-job", "http-acquire", "done")))
            assertTrue(model.externalSaves.value.saved.isNotEmpty())
        } else {
            refresh(model, answer(true))
            assertTrue(model.externalSaves.value.saved.isEmpty())
        }
        assertFalse("the owner no longer polls a settled request", model.externalSaves.value.pending)
        assertEquals(1, requests.get())
    }

    @Test
    fun youtubeResolutionCannotFallbackIntoAnotherAccount() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        val candidate = YouTubeCandidate("abcdefghijk", "Private song")
        val previous = ExternalDiscoveryApi.isFailClosed()
        val settings = model.settings.value
        try {
            // The status collector reapplies model settings on every channel change.
            model.settings.value = settings.copy(p2pOnlyMetadata = true)
            ExternalDiscoveryApi.configureLocalMeta(a.apiUrl, true)
            model.saveYouTubeTrack(candidate, "Artist", "Album")
            model.status.value = a.copy(channel = "B")
            drainMain()
            assertEquals("no fallback submission under B", 0, requests.get())
            assertTrue("B's resolver stays offline", ExternalDiscoveryApi.isFailClosed())
            model.saveYouTubeTrack(candidate, "Artist", "Album")
            runMain("a current resolution can fall back") { release != null }
            assertEquals(1, requests.get())
            release!!.invoke()
            release = null
            drainMain()
        } finally {
            model.settings.value = settings
            ExternalDiscoveryApi.configureLocalMeta(a.apiUrl, previous)
        }
    }

    @Test
    fun soundCloudReplyCannotInvalidateAnotherAccountsPoll() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        acquireReply = job("private-a", "soundcloud", "queued")
        model.saveSoundCloudTrack(SoundCloudCandidate("123", "Private song", url = "https://example.org/song"))
        runMain("SoundCloud save started") { release != null }
        model.status.value = a.copy(channel = "B")
        refresh(model, answer(true, job("b", "soundcloud", "queued")))
        holdPoll = true
        answer = answer(true, job("b", "soundcloud", "done"))
        model.refreshAcquireJobs()
        runMain("B's poll held") { releasePoll != null }
        holdRefreshes = true
        model.notice.value = "B"
        release!!.invoke()
        release = null
        drainMain()
        assertEquals("B never sees A's job", listOf("b"), model.acquireJobs.value.map { it.jobId })
        assertEquals("B", model.notice.value)
        releasePoll!!.invoke()
        releasePoll = null
        runMain("B's poll remains valid") { model.acquireJobs.value.singleOrNull()?.isDone == true }
    }

    @Test
    fun lateStreamSubmissionCannotReplaceAnotherAccountsJobs() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        acquireReply = job("private-a", "http-acquire", "transferring")
        model.saveStreamingTrackToLibrary(streamTrack())
        runMain("stream request reached engine") { release != null }
        model.status.value = a.copy(channel = "B")
        refresh(model, answer(true, job("b", "http-acquire", "transferring")))
        model.notice.value = "B"
        holdPoll = true
        answer = answer(true, job("b", "http-acquire", "done"))
        model.refreshAcquireJobs()
        runMain("B's current poll is held") { releasePoll != null }
        holdRefreshes = true
        release!!.invoke()
        release = null
        drainMain()
        assertEquals("only B's jobs remain", listOf("b"), model.acquireJobs.value.map { it.jobId })
        assertTrue(model.streamingSaveJobs.value.isEmpty())
        assertEquals("B", model.notice.value)
        releasePoll!!.invoke()
        releasePoll = null
        runMain("B's outstanding poll still applies") { model.acquireJobs.value.singleOrNull()?.isDone == true }
    }

    private fun streamTrack() = TrackItem(
        entry = Entry("key", "id", "Song", 0L, "", false, streamUrl = ""),
        title = "Song", artist = "Artist", album = "Album", albumKey = "", hue = 0, seed = 0L,
        externalStreamSource = "test", externalSaveUrl = "https://example.org/song",
    )

    @Test
    fun aPreSubmissionPollCannotEraseAStreamBinding() = withModel { model ->
        val a = model.status.value!!.copy(channel = "A")
        model.status.value = a
        refresh(model, answer(true))
        val track = streamTrack()
        val running = job("new-job", "http-acquire", "transferring")
        acquireReply = running
        model.saveStreamingTrackToLibrary(track)
        runMain("stream request reached engine") { release != null }
        holdPoll = true
        model.refreshAcquireJobs()
        runMain("empty answer is held") { releasePoll != null }
        // Hold the post-submit refresh too so the old empty answer arrives first.
        holdRefreshes = true
        answer = answer(true, running)
        val submit = release!!
        release = null
        submit()
        runMain("submitted job was bound") { laterPolls.isNotEmpty() && "new-job" in model.streamingSaveJobs.value.values }
        releasePoll!!.invoke()
        releasePoll = null
        drainMain()
        assertTrue("the older answer cannot erase the new save", "new-job" in model.streamingSaveJobs.value.values)
        holdRefreshes = false
        while (true) (laterPolls.poll() ?: break).invoke()
        drainMain()
        model.status.value = a.copy(channel = "B")
        refresh(model, answer(false))
        assertTrue("B sees no stream association", model.streamingSaveJobs.value.isEmpty())
        model.status.value = a
        refresh(model, answer(true, running))
        assertTrue("A retains its binding", "new-job" in model.streamingSaveJobs.value.values)
        refresh(model, answer(true))
        assertTrue("later authoritative removal applies", model.streamingSaveJobs.value.isEmpty())
        assertTrue(model.streamingSavedKeys.value.isEmpty())
    }

    @Test
    fun recoveryIsInformationNotARetryableTransfer() {
        val notice = AcquireJob.from(job("soulseek-recovery", "soulseek", "failed"))
        assertFalse("a recovery notice has no job to retry", notice.canRetry)
        assertTrue("the user gets recovery guidance", notice.statusLabel().contains("original account"))
        assertTrue("real failures keep retry", AcquireJob.from(job("real", "soulseek", "failed")).canRetry)
    }

    /** Serves [next] and waits until AppModel applied it. */
    private fun refresh(model: AppModel, next: JSONObject) {
        answer = next
        val before = served.get()
        model.refreshAcquireJobs()
        runMain("the job list was read") { served.get() > before }
        drainMain()
    }

    private fun drainMain() {
        // The answer is applied on Main after the read returns.
        val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(300)
        while (System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
    }

    private fun withModel(block: (AppModel) -> Unit) {
        // A stand-in engine: every request gets the current answer.
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val engine = thread(isDaemon = true) {
            while (true) {
                val client = try { server.accept() } catch (_: SocketException) { break }
                // A speculative startup connection can sit idle while the tested request arrives on another socket.
                thread(isDaemon = true) serve@{
                    val input = client.getInputStream().bufferedReader(Charsets.ISO_8859_1)
                    val line = input.readLine()
                    if (line == null) {
                        client.close()
                        return@serve
                    }
                    var length = 0L
                    while (true) {
                        val header = input.readLine()?.takeIf { it.isNotEmpty() } ?: break
                        if (header.startsWith("Content-Length:", ignoreCase = true)) length = header.substringAfter(':').trim().toLong()
                    }
                    while (length > 0) {
                        val read = input.skip(length)
                        if (read == 0L) break
                        length -= read
                    }
                    val jobs = line.startsWith("GET /v1/jobs ")
                    val acquire = line.startsWith("POST /v1/acquire ") ||
                        line.startsWith("POST /v1/providers/youtube/mirror ") ||
                        line.startsWith("POST /v1/providers/soundcloud/mirror ")
                    val firstAcquire = acquire && requests.incrementAndGet() == 1
                    val body = (if (jobs) answer else if (acquire) acquireReply ?: JSONObject() else JSONObject()).toString().toByteArray(Charsets.UTF_8)
                    val status = if (jobs || (acquire && acquireReply != null)) "200 OK" else "404 Not Found"
                    val head = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                    val send: () -> Unit = {
                        client.use {
                            it.getOutputStream().write(head.toByteArray(Charsets.UTF_8) + body)
                            it.getOutputStream().flush()
                            if (jobs) served.incrementAndGet()
                        }
                    }
                    if (jobs && holdRefreshes) {
                        laterPolls.add(send)
                    } else if (jobs && holdPoll) {
                        holdPoll = false
                        releasePoll = send
                    } else if ((jobs && holdNext) || firstAcquire) {
                        holdNext = false
                        release = send
                    } else try {
                        send()
                    } catch (e: SocketException) {
                        // Startup requests unrelated to this test can be cancelled as the model refreshes.
                        if (jobs || acquire) throw e
                    }
                }
            }
        }
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            model.status.value = Status.from(JSONObject().put("apiUrl", "http://127.0.0.1:${server.localPort}"))
            block(model)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
            try {
                shutDown(model)
            } catch (t: Throwable) {
                failure?.addSuppressed(t) ?: throw t
            } finally {
                while (true) (laterPolls.poll() ?: break).invoke()
                releasePoll?.invoke()
                release?.invoke()
                server.close()
                engine.join(3_000)
            }
        }
    }

    private fun runMain(label: String, cond: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!cond() && System.nanoTime() < end) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        assertTrue(label, cond())
    }

    private fun shutDown(model: AppModel) {
        model.onCleared()
        val worker = model.worker
        val jobs = listOf(
            (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.isCompleted } && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(10)
        }
        (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS)
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
