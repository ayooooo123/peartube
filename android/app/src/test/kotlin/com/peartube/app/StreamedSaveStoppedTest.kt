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
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

/** A streamed song whose save job leaves the job list, as after an engine restart, is not shown as saved. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class StreamedSaveStoppedTest {
    @Volatile private var reply = JSONObject().put("jobs", JSONArray())
    private val lists = AtomicInteger()

    // The HTTP API of the engine: it answers every request with [reply].
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1")).also { server ->
        thread(isDaemon = true) {
            while (true) {
                val socket = runCatching { server.accept() }.getOrNull() ?: break
                runCatching {
                    socket.use {
                        val input = it.getInputStream().bufferedReader()
                        val request = input.readLine().orEmpty()
                        while (!input.readLine().isNullOrEmpty()) Unit
                        val body = reply.toString().toByteArray()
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
        // By name: the class must also compile on code without this list.
        val stopped = model.javaClass.methods.firstOrNull { it.name == "getStreamingStoppedKeys" }
        assertTrue("the person sees that the save stopped", stopped != null)
        assertEquals(setOf("song"), (stopped!!.invoke(model) as kotlinx.coroutines.flow.StateFlow<*>).value)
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

    private fun jobs(status: String) =
        JSONObject().put("jobs", JSONArray().put(JSONObject().put("jobId", "j1").put("id", "yt:x").put("status", status)))

    // A streamed song whose save runs as job j1, which a job list showed.
    private fun track(status: String) {
        reply = jobs(status)
        model.streamingSaveJobs.value = mapOf("song" to "j1")
        model.status.value = Status.from(JSONObject().put("apiUrl", "http://127.0.0.1:${server.localPort}"))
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
