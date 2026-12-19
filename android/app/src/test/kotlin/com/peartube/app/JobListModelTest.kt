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
    @Volatile private var holdNext = false
    @Volatile private var release: (() -> Unit)? = null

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
                run {
                    val buf = ByteArray(8192)
                    val n = client.getInputStream().read(buf)
                    val jobs = n > 0 && String(buf, 0, n, Charsets.UTF_8).startsWith("GET /v1/jobs ")
                    val body = (if (jobs) answer else JSONObject()).toString().toByteArray(Charsets.UTF_8)
                    val status = if (jobs) "200 OK" else "404 Not Found"
                    val head = "HTTP/1.1 $status\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                    val send: () -> Unit = {
                        client.use {
                            it.getOutputStream().write(head.toByteArray(Charsets.UTF_8) + body)
                            it.getOutputStream().flush()
                            if (jobs) served.incrementAndGet()
                        }
                    }
                    if (jobs && holdNext) {
                        holdNext = false
                        release = send
                    } else send()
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
